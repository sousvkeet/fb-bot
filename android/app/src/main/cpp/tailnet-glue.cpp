// The thin JNI layer between the Android app and the embedded tailnet sidecar: the C functions exported
// by android/go-tailscale (built with -buildmode=c-archive and linked into this library, one self-contained
// .so per ABI). Same shape as node-glue.cpp: Go exports C functions, this file turns them into Java_*
// natives so the sidecar is an ordinary loaded library — Android refuses to exec() binaries out of app
// data, but dlopen of jniLibs is fine.
//
// The C functions return C.CString-allocated strings; they are handed to Java as jstrings here and freed
// with tsGoFree, so nothing leaks across the boundary.

#include <jni.h>
#include <android/log.h>

#include <string>

#define LOG_TAG "TAILSCALE"
#define LOGI(...) ((void)__android_log_print(ANDROID_LOG_INFO, LOG_TAG, __VA_ARGS__))
#define LOGE(...) ((void)__android_log_print(ANDROID_LOG_ERROR, LOG_TAG, __VA_ARGS__))

extern "C" {
int tsGoStart(const char *authKey, const char *stateDir, const char *hostname);
void tsGoStop(void);
char *tsGoError(void);
char *tsGoStatus(void);
char *tsGoRunningKey(void);
void tsGoFree(char *p);
}

static std::string jstr(JNIEnv *env, jstring in) {
    if (in == nullptr) return std::string();
    const char *chars = env->GetStringUTFChars(in, nullptr);
    std::string out(chars);
    env->ReleaseStringUTFChars(in, chars);
    return out;
}

static jstring takeString(JNIEnv *env, char *owned) {
    if (owned == nullptr) return nullptr;
    jstring out = env->NewStringUTF(owned);
    tsGoFree(owned);
    return out;
}

extern "C" JNIEXPORT jint JNICALL
Java_com_facebookbot_app_TailscaleBridge_nativeStart(JNIEnv *env, jobject, jstring key, jstring stateDir, jstring hostname) {
    const std::string k = jstr(env, key);
    const std::string d = jstr(env, stateDir);
    const std::string h = jstr(env, hostname);
    const int rc = tsGoStart(k.c_str(), d.c_str(), h.c_str());
    if (rc != 0) LOGE("sidecar start failed (%d): %s", rc, tsGoError() ? "see TAILSCALE log" : "");
    return rc;
}

extern "C" JNIEXPORT void JNICALL
Java_com_facebookbot_app_TailscaleBridge_nativeStop(JNIEnv *, jobject) {
    tsGoStop();
}

extern "C" JNIEXPORT jstring JNICALL
Java_com_facebookbot_app_TailscaleBridge_nativeStatus(JNIEnv *env, jobject) {
    return takeString(env, tsGoStatus());
}

extern "C" JNIEXPORT jstring JNICALL
Java_com_facebookbot_app_TailscaleBridge_nativeRunningKey(JNIEnv *env, jobject) {
    return takeString(env, tsGoRunningKey());
}

extern "C" JNIEXPORT jstring JNICALL
Java_com_facebookbot_app_TailscaleBridge_nativeError(JNIEnv *env, jobject) {
    return takeString(env, tsGoError());
}