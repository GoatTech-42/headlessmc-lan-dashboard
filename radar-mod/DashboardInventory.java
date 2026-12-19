package local.hmc;

import com.google.gson.Gson;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.util.ArrayList;
import java.util.List;
import java.util.Objects;
import me.earth.headlessmc.mc.commands.AbstractMinecraftCommand;
import me.earth.headlessmc.mc.commands.MinecraftContext;
import me.earth.headlessmc.mc.commands.ScheduledCommand;
import picocli.CommandLine;

@CommandLine.Command(name = "dashboard-inventory", description = "Operate the client's own inventory slots.")
public final class DashboardInventory extends AbstractMinecraftCommand implements ScheduledCommand {
    private static final Gson JSON = new Gson();
    private static Access access;
    enum Action { open, close, click, split, quick, select, drag }
    @CommandLine.Parameters(index = "0") private String request;
    @CommandLine.Parameters(index = "1") private int revision;
    @CommandLine.Parameters(index = "2") private Action action;
    @CommandLine.Parameters(index = "3") private int slot;
    @CommandLine.Parameters(index = "4") private int target;

    public DashboardInventory(MinecraftContext context) { super(context); }

    @Override protected void execute() {
        if (!request.matches("[a-f0-9]{32}")) return;
        Snapshot snapshot = null;
        String error = null;
        try {
            Access game = access();
            snapshot = game.snapshot();
            if (revision != snapshot.revision()) error = "Inventory changed. Review the current slots and try again.";
            else if (!snapshot.editable()) error = "Return to the world in Survival or Adventure mode before editing the inventory.";
            else if (!snapshot.open() && action != Action.open) error = "Open the Minecraft inventory first.";
            else if (!valid()) error = "Choose a valid inventory slot.";
            else if (action == Action.drag && snapshot.cursor() != null) error = "Put down the item on your cursor first.";
            else if (action == Action.close && snapshot.cursor() != null) error = "Place the item on your cursor in a slot before closing.";
            else {
                Stack source = slot >= 0 ? snapshot.slots().get(slot) : null;
                game.apply(action, slot, target, source);
                snapshot = game.snapshot();
            }
        } catch (ReflectiveOperationException | RuntimeException failure) {
            error = "Minecraft could not complete the inventory action. Review the slots and try again.";
        }
        System.out.println("HMC_INVENTORY_V1 " + JSON.toJson(new Reply(request, snapshot, error)));
    }

    private boolean valid() {
        if (action == Action.open || action == Action.close) return slot == -1;
        if (slot < 0 || slot >= 46) return false;
        if (action == Action.select) return slot >= 36 && slot <= 44;
        return action != Action.drag || (target > 0 && target < 46 && target != slot);
    }

    static Snapshot read() throws ReflectiveOperationException { return access().snapshot(); }

    private static Access access() throws ReflectiveOperationException {
        if (access == null) access = new Access();
        return access;
    }

    record Stack(String id, String name, int count) {}
    private record Slots(boolean editable, boolean open, int selected, List<Stack> items, Stack cursor) {}
    record Snapshot(boolean editable, boolean open, int revision, int selected, List<Stack> slots, Stack cursor) {}
    private record Reply(String request, Snapshot inventory, String error) {}

    private static final class Access {
        private final Object client;
        private final Field player, manager, screen, overlay, ownHandler, activeHandler, syncId;
        private final Method getInventory, selected, select, getSlot, slotStack, cursor;
        private final Method empty, item, name, count, plainText, itemId, click, gameMode, setScreen, closeScreen;
        private final java.lang.reflect.Constructor<?> openScreen;
        private final Class<?> inventoryScreen;
        private final Object itemRegistry, pickup, quick;
        private Object lastPlayer;
        private Slots lastSlots;
        private int revision;

        Access() throws ReflectiveOperationException {
            Class<?> mc = Class.forName("net.minecraft.class_310");
            Class<?> playerEntity = Class.forName("net.minecraft.class_1657");
            Class<?> handler = Class.forName("net.minecraft.class_1703");
            Class<?> actionType = Class.forName("net.minecraft.class_1713");
            Class<?> stack = Class.forName("net.minecraft.class_1799");
            inventoryScreen = Class.forName("net.minecraft.class_490");
            client = mc.getMethod("method_1551").invoke(null);
            player = mc.getField("field_1724");
            manager = mc.getField("field_1761");
            screen = mc.getField("field_1755");
            setScreen = mc.getMethod("method_1507", screen.getType());
            closeScreen = screen.getType().getMethod("method_25419");
            openScreen = inventoryScreen.getConstructor(playerEntity);
            overlay = mc.getDeclaredField("field_18175");
            overlay.setAccessible(true);
            ownHandler = playerEntity.getField("field_7498");
            activeHandler = playerEntity.getField("field_7512");
            gameMode = manager.getType().getMethod("method_2920");
            getInventory = playerEntity.getMethod("method_31548");
            selected = getInventory.getReturnType().getMethod("method_67532");
            select = getInventory.getReturnType().getMethod("method_61496", int.class);
            syncId = handler.getField("field_7763");
            getSlot = handler.getMethod("method_7611", int.class);
            slotStack = getSlot.getReturnType().getMethod("method_7677");
            cursor = handler.getMethod("method_34255");
            empty = stack.getMethod("method_7960");
            item = stack.getMethod("method_7909");
            name = stack.getMethod("method_7964");
            count = stack.getMethod("method_7947");
            plainText = name.getReturnType().getMethod("getString");
            itemRegistry = Class.forName("net.minecraft.class_7923").getField("field_41178").get(null);
            itemId = Class.forName("net.minecraft.class_2378").getMethod("method_10221", Object.class);
            click = manager.getType().getMethod("method_2906", int.class, int.class, int.class, actionType, playerEntity);
            pickup = actionType.getField("field_7790").get(null);
            quick = actionType.getField("field_7794").get(null);
        }

        Snapshot snapshot() throws ReflectiveOperationException {
            Object entity = player.get(client);
            if (entity == null) return new Snapshot(false, false, revision, 0, List.of(), null);
            Object handler = ownHandler.get(entity);
            Object activeScreen = screen.get(client);
            boolean open = inventoryScreen.isInstance(activeScreen);
            Object interaction = manager.get(client);
            Object mode = interaction == null ? null : gameMode.invoke(interaction);
            boolean normalInventory = mode instanceof Enum<?> value
                && (value.name().equals("SURVIVAL") || value.name().equals("ADVENTURE"));
            boolean editable = normalInventory && handler == activeHandler.get(entity)
                && overlay.get(client) == null && (activeScreen == null || open);
            var items = new ArrayList<Stack>(46);
            for (int i = 0; i < 46; i++) items.add(stack(slotStack.invoke(getSlot.invoke(handler, i))));
            var slots = new Slots(editable, open, (int) selected.invoke(getInventory.invoke(entity)),
                items, stack(cursor.invoke(handler)));
            if (lastPlayer != entity || !Objects.equals(lastSlots, slots)) {
                lastPlayer = entity;
                lastSlots = slots;
                revision++;
            }
            return new Snapshot(editable, open, revision, slots.selected(), slots.items(), slots.cursor());
        }

        private Stack stack(Object value) throws ReflectiveOperationException {
            if ((boolean) empty.invoke(value)) return null;
            String label = (String) plainText.invoke(name.invoke(value));
            return new Stack(itemId.invoke(itemRegistry, item.invoke(value)).toString(),
                label.substring(0, Math.min(label.length(), 96)), (int) count.invoke(value));
        }

        void apply(Action action, int slot, int target, Stack source) throws ReflectiveOperationException {
            Object entity = player.get(client);
            Object handler = ownHandler.get(entity);
            if (action == Action.open) {
                if (!inventoryScreen.isInstance(screen.get(client))) setScreen.invoke(client, openScreen.newInstance(entity));
            } else if (action == Action.close) {
                closeScreen.invoke(screen.get(client));
            } else if (action == Action.select) {
                select.invoke(getInventory.invoke(entity), slot - 36);
            } else {
                int sync = syncId.getInt(handler);
                Object interaction = manager.get(client);
                if (action == Action.drag) {
                    if (source == null) return;
                    click.invoke(interaction, sync, slot, 0, pickup, entity);
                    if (stack(cursor.invoke(handler)) != null) click.invoke(interaction, sync, target, 0, pickup, entity);
                } else {
                    click.invoke(interaction, sync, slot, action == Action.split ? 1 : 0,
                        action == Action.quick ? quick : pickup, entity);
                }
            }
            revision++;
        }
    }
}
