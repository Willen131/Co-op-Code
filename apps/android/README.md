# Co-op Code for Android

Install the APK on Android 9 or later with a current Android System WebView. See [phone pairing and shared files](../../docs/user/remote-access.md).

## Build

Install JDK 17, Android SDK Platform 35 and Build Tools 35.0.0. Set `ANDROID_HOME` to that SDK. From this directory, run `gradlew.bat assembleDebug` on Windows or `./gradlew assembleDebug` on macOS or Linux. The installable APK is in `build/outputs/apk/debug/`.

For a signed release, set `COOP_ANDROID_KEYSTORE` to a keystore containing the alias `coop-mobile` and `COOP_ANDROID_KEY_PASSWORD` to its store and key password. Run `gradlew.bat assembleRelease`. Keep the signing key for future updates. APKs signed with a different key require uninstalling the old app and pairing again.
