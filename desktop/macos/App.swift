import Cocoa
import WebKit

final class Workbench: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate {
    private let testing = CommandLine.arguments.contains("--smoke-test")
    private let token = UUID().uuidString
    private let runtime = Process()
    private let input = Pipe()
    private let output = Pipe()
    private var window: NSWindow!
    private var view: WKWebView!
    private var base: URL?
    private var stopping = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        installMenu()
        let config = WKWebViewConfiguration()
        config.preferences.isElementFullscreenEnabled = true
        config.websiteDataStore = .nonPersistent()
        config.userContentController.addUserScript(WKUserScript(
            source: "window.cordiMac = true", injectionTime: .atDocumentStart, forMainFrameOnly: true))
        let frame = NSScreen.main?.visibleFrame.size ?? NSSize(width: 1440, height: 900)
        let bounds = NSRect(x: 0, y: 0, width: min(1440, frame.width * 0.94), height: min(900, frame.height * 0.90))
        window = NSWindow(contentRect: bounds, styleMask: [.titled, .closable, .miniaturizable, .resizable],
                          backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.minSize = NSSize(width: 720, height: 540)
        window.title = "CordiSwarm 2.0 · 正在启动"
        window.center()
        if !testing { window.setFrameAutosaveName("CordiSwarm") }
        view = WKWebView(frame: bounds, configuration: config)
        view.navigationDelegate = self
        view.uiDelegate = self
        view.underPageBackgroundColor = NSColor(red: 0.04, green: 0.08, blue: 0.15, alpha: 1)
        window.contentView = view
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        do { try startRuntime() }
        catch { fail(error.localizedDescription) }
        DispatchQueue.main.asyncAfter(deadline: .now() + 45) {
            if self.base == nil && !self.stopping { self.fail("启动超时，请退出后重新打开。") }
        }
    }

    private func installMenu() {
        let bar = NSMenu()
        func menu(_ name: String) -> NSMenu {
            let item = bar.addItem(withTitle: name, action: nil, keyEquivalent: "")
            let child = NSMenu(title: name)
            item.submenu = child
            return child
        }
        let app = menu("CordiSwarm")
        app.addItem(withTitle: "关于 CordiSwarm", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        app.addItem(.separator())
        app.addItem(withTitle: "隐藏 CordiSwarm", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        app.addItem(withTitle: "退出 CordiSwarm", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        let edit = menu("编辑")
        for (title, method, key) in [("撤销","undo:","z"), ("重做","redo:","Z"), ("剪切","cut:","x"),
                                    ("复制","copy:","c"), ("粘贴","paste:","v"), ("全选","selectAll:","a")] {
            edit.addItem(withTitle: title, action: NSSelectorFromString(method), keyEquivalent: key)
        }
        let windows = menu("窗口")
        windows.addItem(withTitle: "最小化", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        windows.addItem(withTitle: "关闭窗口", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        NSApp.windowsMenu = windows
        NSApp.mainMenu = bar
    }

    private func startRuntime() throws {
        let files = FileManager.default
        let home = testing
            ? files.temporaryDirectory.appendingPathComponent("cordi-test-" + UUID().uuidString)
            : files.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("CordiSwarm")
        try files.createDirectory(at: home, withIntermediateDirectories: true)
        let app = Bundle.main.resourceURL!.appendingPathComponent("app")
        runtime.executableURL = Bundle.main.executableURL!.deletingLastPathComponent().appendingPathComponent("node")
        runtime.arguments = ["host.mjs"]
        runtime.currentDirectoryURL = app
        var env = ProcessInfo.processInfo.environment
        env["CORDISWARM_DESKTOP_HOME"] = home.path
        runtime.environment = env
        runtime.standardInput = input
        runtime.standardOutput = output
        runtime.standardError = FileHandle.standardError
        runtime.terminationHandler = { _ in
            DispatchQueue.main.async {
                if self.stopping { NSApp.reply(toApplicationShouldTerminate: true) }
                else { self.fail("本机服务已退出，请检查登录钥匙串是否可用并重新打开应用。") }
            }
        }
        try runtime.run()
        input.fileHandleForWriting.write(Data((token + "\n").utf8))
        DispatchQueue.global().async {
            var pending = Data()
            let reader = self.output.fileHandleForReading
            while true {
                let chunk = reader.availableData
                if chunk.isEmpty { break }
                pending.append(chunk)
                while let end = pending.firstIndex(of: 10) {
                    let line = String(decoding: pending[..<end], as: UTF8.self)
                    pending.removeSubrange(...end)
                    if line.hasPrefix("CORDI_READY ") {
                        DispatchQueue.main.async { self.navigate(line) }
                    }
                }
            }
        }
    }

    private func navigate(_ line: String) {
        let parts = line.split(separator: " ")
        guard !stopping, base == nil, parts.count == 3, let port = UInt16(parts[1]),
              let url = URL(string: "http://127.0.0.1:\(port)/?desktop=\(parts[2])") else { return }
        base = url
        var request = URLRequest(url: url)
        request.setValue(token, forHTTPHeaderField: "X-CordiSwarm-Desktop")
        view.load(request)
    }

    private func fail(_ message: String) {
        if testing {
            FileHandle.standardError.write(Data((message + "\n").utf8))
            exit(1)
        }
        let alert = NSAlert()
        alert.messageText = "CordiSwarm"
        alert.informativeText = message
        alert.runModal()
        NSApp.terminate(nil)
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        guard runtime.isRunning else { return .terminateNow }
        stopping = true
        input.fileHandleForWriting.closeFile()
        DispatchQueue.main.asyncAfter(deadline: .now() + 10) {
            if self.runtime.isRunning { self.runtime.terminate() }
        }
        return .terminateLater
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { decisionHandler(.cancel); return }
        if action.shouldPerformDownload || url.scheme == "blob" {
            decisionHandler(.download)
        } else if url.scheme == "http" && url.host == "127.0.0.1" && url.port == base?.port {
            decisionHandler(.allow)
        } else {
            decisionHandler(.cancel)
            if action.navigationType == .linkActivated && ["http", "https"].contains(url.scheme ?? "") {
                NSWorkspace.shared.open(url)
            }
        }
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
    }

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse,
                  suggestedFilename: String, completionHandler: @escaping (URL?) -> Void) {
        let panel = NSSavePanel()
        panel.nameFieldStringValue = suggestedFilename
        panel.beginSheetModal(for: window) { answer in completionHandler(answer == .OK ? panel.url : nil) }
    }

    func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin,
                 initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType,
                 decisionHandler: @escaping (WKPermissionDecision) -> Void) {
        guard origin.host == "127.0.0.1", origin.port == base?.port, type == .microphone else {
            decisionHandler(.deny)
            return
        }
        decisionHandler(.prompt)
    }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.beginSheetModal(for: window) { answer in completionHandler(answer == .OK ? panel.urls : nil) }
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let alert = NSAlert()
        alert.messageText = message
        alert.addButton(withTitle: "确定")
        alert.addButton(withTitle: "取消")
        alert.beginSheetModal(for: window) { answer in completionHandler(answer == .alertFirstButtonReturn) }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        if !stopping { fail(error.localizedDescription) }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        window.title = "CordiSwarm 2.0"
        guard testing else { return }
        let check = """
          if (!document.querySelector('.cs-shell') || !document.querySelector('#setup-title') ||
              !document.body.innerText.includes('钥匙串')) throw new Error('model setup not visible');
          const res = await fetch('/rpc', {method:'POST', headers:{'content-type':'application/json'},
              body: JSON.stringify({method:'llm.providers',params:{}})});
          const data = await res.json();
          return res.ok && data.ok && data.result.selected === 'openai';
        """
        webView.callAsyncJavaScript(check, arguments: [:], in: nil, in: .page) { result in
            guard case let .success(value) = result, (value as? Bool) == true else {
                self.fail("Native WebKit check failed: \(result)")
                return
            }
            print("PASS: Cocoa window, WebKit model setup and authenticated RPC")
            NSApp.terminate(nil)
        }
    }
}

let app = NSApplication.shared
let workbench = Workbench()
app.setActivationPolicy(.regular)
app.delegate = workbench
app.run()
