using System;
using System.Security.Cryptography;
using System.Text;

static class KeyStore
{
    static int Main(string[] args)
    {
        Console.InputEncoding = Console.OutputEncoding = new UTF8Encoding(false);
        var text = Console.In.ReadToEnd();
        try {
            if (args[0] == "write") {
                var encrypted = ProtectedData.Protect(Encoding.UTF8.GetBytes(text), null, DataProtectionScope.CurrentUser);
                Console.Write(Convert.ToBase64String(encrypted));
            } else {
                var clear = ProtectedData.Unprotect(Convert.FromBase64String(text), null, DataProtectionScope.CurrentUser);
                Console.Write(Encoding.UTF8.GetString(clear));
            }
            return 0;
        } catch (CryptographicException) { return 1; }
    }
}
