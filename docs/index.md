# Scrcpy (Wi-Fi ADB POC)

Mirror and control Android devices over Wi-Fi ADB inside a Termix tab.

## Quick Start

1. **Direct TCP (`IP:5555`)**: Enable TCP ADB (`adb tcpip 5555`), enter the device IP and port, and confirm the RSA debugging prompt on the phone.
2. **ADB Server (`127.0.0.1:5037`)**: For Android 11+ Wireless Debugging with pairing code, pair and connect via the ADB Server mode controls, then select the device and click **Mirror Selected**.
