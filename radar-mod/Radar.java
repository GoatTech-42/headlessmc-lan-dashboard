package local.hmc;

import com.google.gson.Gson;
import net.fabricmc.api.ClientModInitializer;
import java.lang.reflect.Method;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.concurrent.Executor;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

public final class Radar implements ClientModInitializer {
    private static final int RANGE = 32;
    private record Point(double x, double y, double z) {
        double distance(Point other) { return Math.hypot(Math.hypot(x - other.x, y - other.y), z - other.z); }
    }
    private record Entity(int id, String kind, Point position, String name) {}
    private record Aim(String target, boolean breaking, String inputBlocker) {}
    private record Snapshot(boolean connected, Point origin, List<Entity> entries, DashboardHold.Observed hold, Aim aim,
                            DashboardInventory.Snapshot inventory) {}

    @Override public void onInitializeClient() {
        try {
            initializeScanner();
        } catch (ReflectiveOperationException error) {
            System.err.println("HMC_RADAR_UNAVAILABLE Mapping mismatch. Use Minecraft 1.21.11 on Fabric.");
        }
    }

    private void initializeScanner() throws ReflectiveOperationException {
        Class<?> clientClass = Class.forName("net.minecraft.class_310");
        Class<?> entityClass = Class.forName("net.minecraft.class_1297");
        Class<?> playerClass = Class.forName("net.minecraft.class_1657");
        var getProfile = playerClass.getMethod("method_7334");
        var profileName = getProfile.getReturnType().getMethod("name");
        Class<?> hostileClass = Class.forName("net.minecraft.class_1588");
        Class<?> animalClass = Class.forName("net.minecraft.class_1429");
        var getClient = clientClass.getMethod("method_1551");
        var worldField = clientClass.getField("field_1687");
        var playerField = clientClass.getField("field_1724");
        var targetField = clientClass.getField("field_1765");
        var targetType = targetField.getType().getMethod("method_17783");
        var managerField = clientClass.getField("field_1761");
        var isBreaking = managerField.getType().getMethod("method_2923");
        var mouseField = clientClass.getField("field_1729");
        var isMouseLocked = mouseField.getType().getMethod("method_1613");
        var screenField = clientClass.getField("field_1755");
        var accessibilityOnboarding = Class.forName("net.minecraft.class_8032");
        var overlayField = clientClass.getDeclaredField("field_18175");
        overlayField.setAccessible(true);
        var cooldownField = clientClass.getDeclaredField("field_1771");
        cooldownField.setAccessible(true);
        var usingItem = playerField.getType().getMethod("method_6115");
        var getEntities = worldField.getType().getMethod("method_18112");
        var invisible = entityClass.getMethod("method_5767");
        var id = entityClass.getMethod("method_5628");
        var x = entityClass.getMethod("method_23317");
        var y = entityClass.getMethod("method_23318");
        var z = entityClass.getMethod("method_23321");
        var gson = new Gson();
        var queued = new AtomicBoolean();
        var bindings = new java.util.concurrent.atomic.AtomicReference<DashboardHold.NativeBindings>();
        var timer = Executors.newSingleThreadScheduledExecutor(task -> {
            Thread thread = new Thread(task, "Dashboard radar timer");
            thread.setDaemon(true);
            return thread;
        });
        timer.scheduleWithFixedDelay(() -> {
            try {
                Object client = getClient.invoke(null);
                if (!(client instanceof Executor executor) || !queued.compareAndSet(false, true)) return;
                executor.execute(() -> {
                    try {
                        Object world = worldField.get(client);
                        Object player = playerField.get(client);
                        if (world == null || player == null) {
                            System.out.println("HMC_RADAR_V1 " + gson.toJson(new Snapshot(false, null, List.of(), null, null, null)));
                            return;
                        }
                        Point origin = position(player, x, y, z);
                        var nearby = new ArrayList<Entity>();
                        for (Object entity : (Iterable<?>) getEntities.invoke(world)) {
                            if (entity == player || (boolean) invisible.invoke(entity)) continue;
                            Point point = position(entity, x, y, z);
                            if (origin.distance(point) > RANGE) continue;
                            String kind = playerClass.isInstance(entity) ? "player" : hostileClass.isInstance(entity) ? "hostile"
                                : animalClass.isInstance(entity) ? "animal" : "other";
                            String name = kind.equals("player") ? (String) profileName.invoke(getProfile.invoke(entity)) : null;
                            nearby.add(new Entity((int) id.invoke(entity), kind, point, name));
                        }
                        nearby.sort(Comparator.comparingDouble(entity -> origin.distance(entity.position())));
                        DashboardHold.Observed hold = null;
                        try {
                            if (bindings.get() == null) bindings.set(DashboardHold.NativeBindings.open());
                            hold = bindings.get().observe();
                        } catch (ReflectiveOperationException | LinkageError | RuntimeException error) {
                            // Radar remains available even if action binding inspection cannot initialize.
                        }
                        Object target = targetField.get(client);
                        Object manager = managerField.get(client);
                        String kind = target == null ? "unknown" : ((Enum<?>) targetType.invoke(target)).name().toLowerCase(java.util.Locale.ROOT);
                        Object screen = screenField.get(client);
                        if (screen == null) screen = overlayField.get(client);
                        String blocker = accessibilityOnboarding.isInstance(screen) ? "onboarding"
                            : screen != null ? "screen"
                            : !(boolean) isMouseLocked.invoke(mouseField.get(client)) ? "mouse-unlocked"
                            : (boolean) usingItem.invoke(player) ? "using-item"
                            : cooldownField.getInt(client) > 0 ? "cooldown" : null;
                        var aim = new Aim(kind, manager != null && (boolean) isBreaking.invoke(manager), blocker);
                        DashboardInventory.Snapshot inventory = null;
                        try {
                            inventory = DashboardInventory.read();
                        } catch (ReflectiveOperationException | LinkageError | RuntimeException ignored) {
                            // Keep radar available on a profile that cannot read the inventory.
                        }
                        System.out.println("HMC_RADAR_V1 " + gson.toJson(new Snapshot(true, origin,
                            nearby.stream().limit(64).toList(), hold, aim, inventory)));
                    } catch (ReflectiveOperationException | RuntimeException error) {
                        timer.shutdown();
                        System.err.println("HMC_RADAR_UNAVAILABLE Client snapshot failed.");
                    } finally {
                        queued.set(false);
                    }
                });
            } catch (ReflectiveOperationException | RuntimeException error) {
                timer.shutdown();
            }
        }, 2, 2, TimeUnit.SECONDS);
    }

    private static Point position(Object entity, Method x, Method y, Method z) throws ReflectiveOperationException {
        return new Point((double) x.invoke(entity), (double) y.invoke(entity), (double) z.invoke(entity));
    }
}
