import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Scanner;

public class GameFixture {
    public static void main(String[] args) throws Exception {
        Path world = Path.of("worlds", "world");
        Files.createDirectories(world);
        if (!Files.exists(world.resolve("level.dat"))) {
            Files.writeString(world.resolve("level.dat"), "fixture-world");
        }
        System.out.println(">   [12:00:00 INFO]: Done (0.123s)! For help, type \"help\"");
        try (Scanner input = new Scanner(System.in)) {
            while (input.hasNextLine()) {
                String line = input.nextLine();
                switch (line) {
                    case "stop" -> { return; }
                    case "list" -> System.out.println("[12:00:00 INFO]: There are 2 of a max of 20 players online: TestA, TestB");
                    case "tps" -> System.out.println("[12:00:00 INFO]: TPS from last 1m, 5m, 15m: *20.0, *20.0, *20.0");
                    case "minecraft:time query gametime" -> System.out.println("[12:00:00 INFO]: The time is 42");
                    case "minecraft:data get entity TestA Pos" -> System.out.println("[12:00:00 INFO]: TestA has the following entity data: [0.0d, -60.0d, 0.0d]");
                    case "minecraft:execute at TestA as @a[name=!TestA,distance=..32,sort=nearest,limit=32] run minecraft:data get entity @s Pos" -> System.out.println("[12:00:00 INFO]: TestB has the following entity data: [4.0d, -60.0d, 1.0d]");
                    case "minecraft:execute at TestA as @e[type=!minecraft:player,distance=..32,sort=nearest,limit=32] run minecraft:data get entity @s Pos" -> System.out.println("[12:00:00 INFO]: Armor Stand has the following entity data: [-2.0d, -60.0d, 3.0d]");
                    case "save-off" -> System.out.println("[12:00:00 INFO]: Automatic saving is now disabled");
                    case "save-all flush" -> System.out.println("[12:00:00 INFO]: Saved the game");
                    case "save-on" -> System.out.println("[12:00:00 INFO]: Automatic saving is now enabled");
                    case "fixture-crash" -> System.exit(7);
                    default -> System.out.println("[12:00:00 INFO]: " + line);
                }
            }
        }
    }
}
