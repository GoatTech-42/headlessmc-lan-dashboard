package local.hmc;

import java.lang.reflect.Field;
import java.lang.reflect.Method;
import me.earth.headlessmc.mc.commands.AbstractMinecraftCommand;
import me.earth.headlessmc.mc.commands.CommandException;
import me.earth.headlessmc.mc.commands.MinecraftContext;
import me.earth.headlessmc.mc.commands.ScheduledCommand;
import picocli.CommandLine;

@CommandLine.Command(name = "dashboard-hold", description = "Sets a Minecraft action binding down or up.")
public final class DashboardHold extends AbstractMinecraftCommand implements ScheduledCommand {
    enum Action { attack, use }
    enum State { down, up }
    @CommandLine.Parameters(index = "0", arity = "0..1") private Action action;
    @CommandLine.Parameters(index = "1", arity = "0..1") private State state;

    public DashboardHold(MinecraftContext context) { super(context); }

    @Override protected void execute() throws CommandException {
        try {
            NativeBindings bindings = NativeBindings.open();
            if (action == null || state == null) {
                ctx.log("HMC_NATIVE_HOLD_V1 ready");
                return;
            }
            Object binding = action == Action.attack ? bindings.attack : bindings.use;
            boolean down = state == State.down;
            if (down && !(boolean) bindings.isPressed.invoke(binding)) {
                int queued = bindings.timesPressed.getInt(binding);
                bindings.timesPressed.setInt(binding, Math.min(queued, 1) + 1);
            }
            bindings.setPressed.invoke(binding, down);
        } catch (ReflectiveOperationException | RuntimeException error) {
            throw new CommandException("Minecraft action bindings are unavailable for this profile.");
        }
    }

    static final class NativeBindings {
        final Object attack;
        final Object use;
        final Method isPressed;
        final Method setPressed;
        final Field timesPressed;

        private NativeBindings(Object attack, Object use, Class<?> binding) throws ReflectiveOperationException {
            this.attack = attack;
            this.use = use;
            isPressed = binding.getMethod("method_1434");
            setPressed = binding.getMethod("method_23481", boolean.class);
            timesPressed = binding.getDeclaredField("field_1661");
            timesPressed.setAccessible(true);
        }

        static NativeBindings open() throws ReflectiveOperationException {
            Class<?> client = Class.forName("net.minecraft.class_310");
            Object instance = client.getMethod("method_1551").invoke(null);
            Field optionsField = client.getField("field_1690");
            Object options = optionsField.get(instance);
            Field attackField = optionsField.getType().getField("field_1886");
            Field useField = optionsField.getType().getField("field_1904");
            return new NativeBindings(attackField.get(options), useField.get(options), attackField.getType());
        }

        Observed observe() throws ReflectiveOperationException {
            return new Observed((boolean) isPressed.invoke(attack), (boolean) isPressed.invoke(use));
        }
    }

    record Observed(boolean attack, boolean use) {}
}
