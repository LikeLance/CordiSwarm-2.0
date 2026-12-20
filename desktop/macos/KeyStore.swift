import Foundation
import Security

// One generic password item per CordiSwarm data directory. Secrets only cross stdin/stdout.
let profile = ProcessInfo.processInfo.environment["CORDISWARM_DESKTOP_HOME"]!
let query: [String: Any] = [
    kSecClass as String: kSecClassGenericPassword,
    kSecAttrService as String: "io.github.likelance.CordiSwarm.providers",
    kSecAttrAccount as String: profile
]

func check(_ status: OSStatus) {
    guard status == errSecSuccess else {
        let message = SecCopyErrorMessageString(status, nil) as String? ?? String(status)
        FileHandle.standardError.write(Data("无法访问 Mac 钥匙串：\(message)\n".utf8))
        exit(1)
    }
}

switch CommandLine.arguments.last {
case "read":
    var request = query
    request[kSecReturnData as String] = true
    var value: CFTypeRef?
    let status = SecItemCopyMatching(request as CFDictionary, &value)
    if status == errSecItemNotFound {
        print("[]")
    } else {
        check(status)
        guard let data = value as? Data else { exit(1) }
        FileHandle.standardOutput.write(data)
    }
case "write":
    let data = FileHandle.standardInput.readDataToEndOfFile()
    if data == Data("[]".utf8) {
        let status = SecItemDelete(query as CFDictionary)
        if status != errSecItemNotFound { check(status) }
    } else {
        let fields = [kSecValueData as String: data]
        let status = SecItemUpdate(query as CFDictionary, fields as CFDictionary)
        if status == errSecItemNotFound {
            var item = query
            item[kSecAttrLabel as String] = "CordiSwarm 模型密钥"
            item[kSecValueData as String] = data
            check(SecItemAdd(item as CFDictionary, nil))
        } else {
            check(status)
        }
    }
default:
    exit(2)
}
