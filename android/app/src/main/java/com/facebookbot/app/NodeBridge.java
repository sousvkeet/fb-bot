package com.facebookbot.app;

/**
 * The single crossing point between the app and the embedded Node.js runtime.
 *
 * <p>libnode.so is nodejs-mobile's prebuilt Node (see android/README.md); libnodeglue.so is our own JNI
 * wrapper compiled from app/src/main/cpp/node-glue.cpp. Loading the glue pulls libnode in through its
 * DT_NEEDED entry, but loading it explicitly first keeps the order obvious.
 */
final class NodeBridge {

    static {
        System.loadLibrary("node");     // libnode.so — the runtime itself
        System.loadLibrary("nodeglue"); // libnodeglue.so — the JNI wrapper around it
    }

    private NodeBridge() {}

    /**
     * Starts Node and <b>blocks</b> until the runtime exits — always call this from a worker thread.
     *
     * @param arguments   the process argv: {"node", "/path/to/bootstrap.mjs", ...}
     * @param modulesPath exported as NODE_PATH (where the server's node_modules live)
     * @param homeDir     exported as HOME, so anything using os.homedir() stays inside app storage
     * @param tmpDir      exported as TMPDIR (/tmp does not exist on Android)
     * @return the exit code node::Start reported
     */
    static native int nativeStartNode(String[] arguments, String modulesPath, String homeDir, String tmpDir);
}