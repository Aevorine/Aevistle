## Security update · 安全更新

- **Windows** checks the signed manifest and verifies the installer again before launch. Only the app's main frame can use the desktop bridge.
- **Android** checks the package name, signing certificates and version before handing the APK to the system installer.
- **Both platforms** reject updates missing from the checksum manifest. Mail parsing and build dependencies have been updated.

Windows 用户请按现有安装方式选择 **setup** 或 **portable**。Android 用户请下载 **APK**。两个平台都会拒绝校验清单中缺失的更新包。Windows 在启动安装前重新校验文件，Android 会核对包名、签名和版本。

[Verification guide / 校验说明](https://github.com/Aevorine/Aevistle/blob/v0.5.4/SECURITY.md#verifying-what-you-downloaded)
