# Termix Scrcpy Plugin (POC)

Proof-of-concept plugin for **Termix** that mirrors and controls an Android device over Wi-Fi ADB directly inside a Termix tab using WebCodecs (`@yume-chan/adb`, `@yume-chan/adb-scrcpy`, `@yume-chan/scrcpy-decoder-webcodecs`) and a backend WebSocket-to-TCP proxy.

## Connection Modes

1. **Direct TCP (`IP:5555`)**:
   - Connects straight from the plugin backend to the phone's `adbd` TCP port (e.g. after `adb tcpip 5555`).
   - Browser/WebView generates and stores an ADB RSA keypair in IndexedDB; confirm the RSA debugging prompt on the Android device.
2. **ADB Server (`127.0.0.1:5037`)**:
   - Connects through a running `adb` server on the Termix host/desktop.
   - Supports Android 11+ **Wireless Debugging** pairing (`Pair IP:port` + 6-digit code), `adb connect`, and device selection.

## Build & Pack

```bash
npm run typecheck
npm run test
npm run build
npm run validate
npm run pack
```

This produces `termix-scrcpy-0.1.0.tmxplug` which can be installed in Termix.
