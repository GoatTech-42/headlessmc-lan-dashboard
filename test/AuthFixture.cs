using System;
using System.IO;
using System.Linq;
using System.Threading;

public static class AuthFixture {
    public static int Main(string[] args) {
        var command = String.Join(" ", args.Where(arg => !arg.StartsWith("-D") && arg != "--provider=default" && arg != "--method=default"));
        if (command == "-version") {
            Console.Error.WriteLine("openjdk version \"21.0.13.1\"");
            return 0;
        }
        if (command == "debug") {
            var home = Environment.GetEnvironmentVariable("HOME");
            foreach (string mode in new[] { "Data", "Config", "State", "Cache", "Mc" }) {
                Console.WriteLine(" - " + mode + ": " + Path.Combine(home, mode.ToLowerInvariant()));
            }
            return 0;
        }
        if (command == "help") { Console.WriteLine("account"); return 0; }
        if (command == "launch --help") { Console.WriteLine("--headless --target --server"); return 0; }
        if (command.EndsWith("--help")) { Console.WriteLine(command); return 0; }
        if (command == "profile edit plain-vanilla") {
            Console.WriteLine("field          value");
            Console.WriteLine("java           " + (File.Exists("wrong-version") ? "25" : "21"));
            return 0;
        }
        if (command == "launch --headless --target profile --server=127.0.0.1:25565 plain-vanilla") {
            var configured = args.Any(arg => arg.StartsWith("-Dhmc.java.versions="));
            var hasHome = !String.IsNullOrEmpty(Environment.GetEnvironmentVariable("JAVA_HOME"));
            if (!configured || !hasHome) return 1;
            File.WriteAllText("launched", "stock-headless-args");
            if (File.Exists("controller-fixture")) {
                const string nearbyPlayer = "[20:40:38] [Render thread/INFO]: [STDOUT]: HMC_RADAR_V1 {\"connected\":true,\"origin\":{\"x\":0,\"y\":64,\"z\":0},\"entries\":[{\"id\":7,\"kind\":\"player\",\"name\":\"FixtureGuest\",\"position\":{\"x\":3,\"y\":64,\"z\":4}}]}";
                Console.WriteLine(nearbyPlayer);
                Console.WriteLine(nearbyPlayer);
                string input;
                while ((input = Console.ReadLine()) != null) {
                    if (input == "help key") Console.WriteLine("Usage: key <name> [-indefinite] [-release] [--duration <ms>]");
                    else if (input == "key") Console.WriteLine("id   name\n32   space\n65   a\n68   d\n75   k\n76   l\n83   s\n87   w");
                    else if (input == "dashboard-hold") Console.WriteLine("HMC_NATIVE_HOLD_V1 ready");
                    else {
                        File.AppendAllText("controller-inbox", input + "\n");
                        if (input.StartsWith("connect ")) Console.WriteLine("HMC_RADAR_V1 {\"connected\":true,\"origin\":{\"x\":0,\"y\":64,\"z\":0},\"entries\":[]}");
                        if (input == "key d -release") return 0;
                    }
                }
            }
            return 0;
        }
        if (command == "account login") {
            Console.WriteLine("To login visit https://www.microsoft.com/link?otc=ABCD-1234");
            Console.Out.Flush();
            Thread.Sleep(1000);
            Console.WriteLine("Logged in to account FixturePlayer successfully!");
            return 0;
        }
        if (command == "account refresh FixturePlayer") {
            File.AppendAllText("attempts", "1");
            var failure = File.Exists("mode") ? File.ReadAllText("mode") : "";
            if (failure == "network") {
                Console.Error.WriteLine("UnknownHostException");
                return 1;
            }
            if (failure == "revoked" || failure == "expired") {
                Console.Error.WriteLine(failure == "revoked" ? "invalid_grant" : "expired_token");
                return 1;
            }
            return 0;
        }
        return 2;
    }
}
