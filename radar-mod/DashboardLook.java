package local.hmc;

import me.earth.headlessmc.mc.commands.AbstractMinecraftCommand;
import me.earth.headlessmc.mc.commands.CommandException;
import me.earth.headlessmc.mc.commands.MinecraftContext;
import me.earth.headlessmc.mc.commands.ScheduledCommand;
import picocli.CommandLine;

@CommandLine.Command(name = "dashboard-look", description = "Set the headless player's vertical aim.")
public final class DashboardLook extends AbstractMinecraftCommand implements ScheduledCommand {
    @CommandLine.Parameters(index = "0") private float pitch;

    public DashboardLook(MinecraftContext context) { super(context); }

    @Override protected void execute() throws CommandException {
        if (!Float.isFinite(pitch) || pitch < -90 || pitch > 90) throw new CommandException("Pitch must be between -90 and 90 degrees.");
        try {
            Class<?> type = Class.forName("net.minecraft.class_310");
            Object client = type.getMethod("method_1551").invoke(null);
            Object player = type.getField("field_1724").get(client);
            if (player == null) throw new CommandException("Join a world before aiming.");
            player.getClass().getMethod("method_36457", float.class).invoke(player, pitch);
        } catch (ReflectiveOperationException | RuntimeException error) {
            throw new CommandException("This Minecraft profile could not apply the requested aim.");
        }
    }
}
