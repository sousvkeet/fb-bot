// The thin JNI layer between the Android app and the embedded Node.js runtime (libnode.so, nodejs-mobile).
//
// Starting Node here is exactly what the `node` binary does: build an argv and call node::Start(argc, argv).
// Two things need care on Android:
//   1. libuv requires every argv string to live in one contiguous block of memory (the Java side hands us
//      strings scattered across the heap, so we copy them into a single buffer), and
//   2. stdout/stderr go nowhere useful by default — they are teed into logcat so the server's logs are
//      visible with `adb logcat -s NODEJS`.
//
// node::Start blocks and runs the event loop until the runtime exits, so callers must run it on a thread
// of their own (NodeService does).

#include <jni.h>
#include <android/log.h>
#include <node.h>

#include <cstdint>
#include <cstdlib>
#include <pthread.h>
#include <string>
#include <unistd.h>
#include <vector>

#define LOG_TAG "NODEJS"
#define LOGI(...) ((void)__android_log_print(ANDROID_LOG_INFO, LOG_TAG, __VA_ARGS__))
#define LOGE(...) ((void)__android_log_print(ANDROID_LOG_ERROR, LOG_TAG, __VA_ARGS__))

static pthread_once_t g_redirect_once = PTHREAD_ONCE_INIT;

// Pumps one redirected stream into logcat until the write end closes.
static void *logReader(void *arg) {
    const int fd = reinterpret_cast<intptr_t>(arg);
    std::string pending;
    char buf[4096];
    ssize_t n;
    while ((n = read(fd, buf, sizeof(buf) - 1)) > 0) {
        buf[n] = '\0';
        pending.append(buf, static_cast<size_t>(n));
        size_t nl;
        // log line by line: partial lines wait for their rest (a crash mid-line still shows up once flushed)
        while ((nl = pending.find('\n')) != std::string::npos) {
            std::string line = pending.substr(0, nl);
            pending.erase(0, nl + 1);
            if (!line.empty() && line.back() == '\r') line.pop_back();
            if (!line.empty()) __android_log_write(ANDROID_LOG_INFO, LOG_TAG, line.c_str());
        }
        if (pending.size() > 65536) { // a stream that never sees a newline: flush what we have rather than grow forever
            __android_log_write(ANDROID_LOG_INFO, LOG_TAG, pending.c_str());
            pending.clear();
        }
    }
    if (!pending.empty()) __android_log_write(ANDROID_LOG_INFO, LOG_TAG, pending.c_str());
    return nullptr;
}

static void redirectStdoutStderr() {
    int p[2];
    if (pipe(p) != 0) {
        LOGE("pipe() failed (%d) — logs will not reach logcat", p[1]);
        return;
    }
    dup2(p[1], STDOUT_FILENO);
    dup2(p[1], STDERR_FILENO);
    close(p[1]); // the process keeps its own copies of fd 1/2, now pointing at the pipe
    pthread_t t;
    if (pthread_create(&t, nullptr, logReader, reinterpret_cast<void *>(static_cast<intptr_t>(p[0]))) != 0)
        LOGE("could not start the log reader thread");
    else
        pthread_detach(t);
}

static void initOnce() {
    redirectStdoutStderr();
}

extern "C" JNIEXPORT jint JNICALL
Java_com_facebookbot_app_NodeBridge_nativeStartNode(JNIEnv *env, jclass /*clazz*/, jobjectArray arguments,
                                                    jstring modulesPath, jstring homeDir, jstring tmpDir) {
    if (modulesPath) {
        const char *v = env->GetStringUTFChars(modulesPath, nullptr);
        setenv("NODE_PATH", v, 1);
        env->ReleaseStringUTFChars(modulesPath, v);
    }
    if (homeDir) {
        const char *v = env->GetStringUTFChars(homeDir, nullptr);
        setenv("HOME", v, 1); // os.homedir() and anything that falls back to it stays inside app storage
        env->ReleaseStringUTFChars(homeDir, v);
    }
    if (tmpDir) {
        const char *v = env->GetStringUTFChars(tmpDir, nullptr);
        setenv("TMPDIR", v, 1); // /tmp does not exist on Android
        env->ReleaseStringUTFChars(tmpDir, v);
    }

    // Java String[] -> one contiguous argv block (libuv requirement), exactly as the `node` CLI expects:
    // argv[0] is the program name ("node"), argv[1] the script to run, the rest are its arguments.
    const jsize count = env->GetArrayLength(arguments);
    std::vector<std::string> strings;
    strings.reserve(static_cast<size_t>(count));
    jsize total = 0;
    for (jsize i = 0; i < count; i++) {
        jstring s = static_cast<jstring>(env->GetObjectArrayElement(arguments, i));
        const char *utf = env->GetStringUTFChars(s, nullptr);
        strings.emplace_back(utf);
        total += static_cast<jsize>(strings.back().size()) + 1;
        env->ReleaseStringUTFChars(s, utf);
        env->DeleteLocalRef(s);
    }
    std::vector<char> buffer(static_cast<size_t>(total), '\0');
    std::vector<char *> argv(static_cast<size_t>(count), nullptr);
    jsize cursor = 0;
    for (jsize i = 0; i < count; i++) {
        argv[static_cast<size_t>(i)] = buffer.data() + cursor;
        __builtin_memcpy(argv[static_cast<size_t>(i)], strings[static_cast<size_t>(i)].c_str(),
                         strings[static_cast<size_t>(i)].size() + 1);
        cursor += static_cast<jsize>(strings[static_cast<size_t>(i)].size()) + 1;
    }

    pthread_once(&g_redirect_once, initOnce);
    LOGI("starting node: %s", argv.empty() ? "(no args)" : argv[0]);
    const int code = node::Start(count, argv.data());
    LOGI("node::Start returned %d", code);
    return static_cast<jint>(code);
}