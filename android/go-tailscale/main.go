// The app's tailnet sidecar: the Tailscale client embedded in the APK, as a shared library.
//
// Built with -buildmode=c-shared into libtsnetgo.so and reached through a JNI glue library (the same
// shape as the Node runtime: Android refuses to exec() binaries out of app data, but dlopen of jniLibs
// is fine). The glue turns the exported C functions below into Java_* natives.
//
// What it does: joins the device's tailnet with an auth key — state persisted in the app's files dir so
// the node identity survives restarts — listens on :3000 on the tailnet address, and forwards every
// connection to the server already running on 127.0.0.1:3000. The dashboard then has a stable 100.x
// address straight from the app: no Tailscale app on the phone, no relay in the middle.
package main

/*
// #cgo LDFLAGS: -llog
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <pthread.h>
#include <android/log.h>

#define TSLOG_TAG "TAILSCALE"

// Go panics and tailscale's own logs bypass Java entirely; inside a shared library they would go nowhere.
// Pump this library's stderr into logcat so a crash leaves a trace the settings screen can copy out.
static int ts_stderr_fd = -1;

static void *ts_stderr_pump(void *arg) {
    (void)arg;
    char buf[4096];
    ssize_t n;
    while ((n = read(ts_stderr_fd, buf, sizeof buf - 1)) > 0) {
        buf[n] = 0;
        __android_log_write(ANDROID_LOG_ERROR, TSLOG_TAG, buf);
    }
    return NULL;
}

__attribute__((constructor)) static void ts_install_stderr_pump(void) {
    int p[2];
    if (pipe(p) != 0) return;
    dup2(p[1], 2);
    close(p[1]);
    ts_stderr_fd = p[0];
    pthread_t t;
    if (pthread_create(&t, NULL, ts_stderr_pump, NULL) == 0) pthread_detach(t);
}

static void tsGoLog(int prio, const char *msg) {
    __android_log_print(prio, TSLOG_TAG, "%s", msg);
}
*/
import "C"

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"strings"
	"sync"
	"unsafe"

	"tailscale.com/tsnet"
)

// The server inside the app; the sidecar only ever speaks to it over loopback.
const targetAddr = "127.0.0.1:3000"

var (
	mu      sync.Mutex
	srv     *tsnet.Server
	cancel  context.CancelFunc
	lastErr string
)

func setErr(err error) {
	mu.Lock()
	defer mu.Unlock()
	if err == nil {
		lastErr = ""
	} else {
		lastErr = err.Error()
	}
}

func getErr() string {
	mu.Lock()
	defer mu.Unlock()
	return lastErr
}

// buildServer is the single place that knows tsnet's field names: the auth key, the hostname the node
// registers under, and where its state lives. Everything else here is transport.
func buildServer(authKey, stateDir, hostname string) (*tsnet.Server, error) {
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		return nil, err
	}
	s := &tsnet.Server{
		AuthKey:  authKey,
		Hostname: hostname,
		Dir:      stateDir, // node key + prefs live here; confirm the field name with `go doc tailscale.com/tsnet Server`
	}
	return s, nil
}

func start(authKey, stateDir, hostname string) error {
	mu.Lock()
	defer mu.Unlock()
	if srv != nil {
		return errors.New("already running")
	}
	if strings.TrimSpace(authKey) == "" {
		return errors.New("no tailnet auth key")
	}
	registerInterfaceGetter() // before Up: netmon must not touch the netlink read Android denies
	s, err := buildServer(authKey, stateDir, hostname)
	if err != nil {
		return err
	}
	// tailscale's own logs into logcat, so its side of the join is as readable as ours
	logf := func(format string, args ...interface{}) {
		msg := format
		if len(args) > 0 {
			msg = fmt.Sprintf(format, args...)
		}
		c := C.CString(msg)
		C.tsGoLog(6, c) // ANDROID_LOG_ERROR
		C.free(unsafe.Pointer(c))
	}
	s.UserLogf = logf
	s.Logf = logf
	ctx, cancelFn := context.WithCancel(context.Background())
	if _, err := s.Up(ctx); err != nil { // blocks until the join completes or the control plane refuses
		s.Close()
		cancelFn()
		return err
	}
	srv = s
	cancel = cancelFn
	go acceptLoop(s)
	return nil
}

func stop() {
	mu.Lock()
	s, c := srv, cancel
	srv, cancel = nil, nil
	mu.Unlock()
	if c != nil {
		c()
	}
	if s != nil {
		s.Close()
	}
}

// acceptLoop puts the tailnet-address listener on :3000 and pipes each connection to the app server.
func acceptLoop(s *tsnet.Server) {
	ln, err := s.Listen("tcp", ":3000")
	if err != nil {
		setErr(err)
		return
	}
	for {
		c, err := ln.Accept()
		if err != nil {
			setErr(err)
			return
		}
		go forward(c)
	}
}

func forward(c net.Conn) {
	defer c.Close()
	up, err := net.Dial("tcp", targetAddr)
	if err != nil {
		return
	}
	defer up.Close()
	done := make(chan struct{}, 2)
	go func() { io.Copy(up, c); done <- struct{}{} }()
	go func() { io.Copy(c, up); done <- struct{}{} }()
	<-done
}

// ---- exported C surface (the JNI glue calls exactly these) -----------------------------------------

//export tsGoStart
func tsGoStart(authKey, stateDir, hostname *C.char) C.int {
	if err := start(C.GoString(authKey), C.GoString(stateDir), C.GoString(hostname)); err != nil {
		setErr(err)
		return -1
	}
	return 0
}

//export tsGoStop
func tsGoStop() {
	stop()
}

//export tsGoError
func tsGoError() *C.char {
	return C.CString(getErr())
}

//export tsGoStatus
// Returns the device's tailnet (100.x) address once joined, "" until then. The caller owns the string:
// hand it to tsGoFree.
func tsGoStatus() *C.char {
	mu.Lock()
	s := srv
	mu.Unlock()
	if s == nil {
		return C.CString("")
	}
	ip4, ip6 := s.TailscaleIPs()
	if ip4.IsValid() {
		return C.CString(ip4.String())
	}
	if ip6.IsValid() {
		return C.CString(ip6.String())
	}
	return C.CString("")
}

//export tsGoFree
func tsGoFree(p *C.char) {
	C.free(unsafe.Pointer(p))
}

func main() {
	// Standalone mode (host testing): TS_AUTH_KEY + TS_STATE_DIR + TS_HOSTNAME env, Ctrl-C to stop.
	// The APK never runs main(); it loads the library and calls the exports above.
	if err := start(os.Getenv("TS_AUTH_KEY"), os.Getenv("TS_STATE_DIR"), os.Getenv("TS_HOSTNAME")); err != nil {
		println("ts sidecar:", err.Error())
		os.Exit(1)
	}
	println("ts sidecar up; tailnet address will appear in tsGoStatus")
	select {}
}