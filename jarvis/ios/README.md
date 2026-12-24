# 未央 iOS 测试包

以未央 1.0.519 为基线，支持 iOS 17 及以上的 iPhone 和 iPad。原生工程由 Capacitor CLI 8.5.2 的 Swift Package Manager 模板生成，许可见 LICENSE-Capacitor。图标沿用未央桌面版。

在 macOS 安装 Xcode 26、Node.js 22 和 npm 后，从 jarvis 目录执行以下命令。

```sh
npm ci
npm run build:mobile
npx cap sync ios
open ios/App/App.xcodeproj
```

在 Xcode 的 Signing & Capabilities 中选择自己的开发团队和可用的唯一 Bundle Identifier，再选择已配对的 iPhone 运行。测试分支生成的 IPA 未包含分发证书和描述文件，安装到真机需要有效签名。不要将账号密码或私钥提交到仓库。

云端对话推荐使用有效证书的 HTTPS 服务器。此版采用分批读取任务进度，应用回到前台会触发已有的恢复流程。文件存入“文件”应用中未央的 Jarvis 文件夹。安卓手机控制、APK 更新、安卓前台常驻服务和专用语音插件不随包提供。
