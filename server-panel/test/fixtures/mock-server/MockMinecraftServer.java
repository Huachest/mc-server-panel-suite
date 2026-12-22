import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.nio.file.StandardCopyOption;
import java.time.LocalDateTime;
import java.time.format.DateTimeFormatter;

/**
 * 测试用 Mock Minecraft 服务端（不包含任何 Mojang 代码）。
 *
 * 行为尽量贴近真实服务端：
 *  - 启动时打印日志并创建 world/level.dat、world/region/r.0.0.mca；
 *  - 打印 "Done (0.4s)! For help, type help" 表示启动完成；
 *  - 收到控制台 "stop" 后模拟保存世界（约 600ms）并以退出码 0 退出；
 *  - 每次保存会把启动次数与时间戳写入 world/data/state.txt，供同步测试校验。
 *
 * 通过环境变量 MCSYNC_MOCK_MODE 模拟异常场景：
 *  - normal（默认）
 *  - crash：启动完成后 500ms 以退出码 1 异常退出
 *  - ignore-stop：忽略 stop 指令（用于测试停止超时）
 *  - fail-start：启动时立即报错退出
 */
public class MockMinecraftServer {
    private static final DateTimeFormatter LOG_TIME = DateTimeFormatter.ofPattern("HH:mm:ss");
    private static final Path WORLD = Paths.get("world");

    private static void log(String level, String message) {
        System.out.println("[" + LocalDateTime.now().format(LOG_TIME) + "] [Server thread/" + level + "]: " + message);
        System.out.flush();
    }

    private static void saveWorld() throws IOException {
        Files.createDirectories(WORLD.resolve("region"));
        Files.createDirectories(WORLD.resolve("data"));
        Files.write(WORLD.resolve("level.dat"), "MOCK_LEVEL_DATA".getBytes(StandardCharsets.UTF_8));
        Files.write(WORLD.resolve("region/r.0.0.mca"), new byte[4096]);
        Path state = WORLD.resolve("data/state.txt");
        int bootCount = 1;
        if (Files.exists(state)) {
            try {
                String existing = new String(Files.readAllBytes(state), StandardCharsets.UTF_8);
                for (String line : existing.split("\\R")) {
                    if (line.startsWith("boots=")) {
                        bootCount = Integer.parseInt(line.substring(6).trim()) + 1;
                    }
                }
            } catch (Exception ignored) {
                bootCount = 1;
            }
        }
        String content = "boots=" + bootCount + "\n"
                + "savedAt=" + LocalDateTime.now() + "\n"
                + "pid=" + ProcessHandle.current().pid() + "\n";
        Path tmp = WORLD.resolve("data/state.txt.tmp");
        Files.write(tmp, content.getBytes(StandardCharsets.UTF_8));
        Files.move(tmp, state, StandardCopyOption.REPLACE_EXISTING);
    }

    public static void main(String[] args) throws Exception {
        String mode = System.getenv("MCSYNC_MOCK_MODE");
        if (mode == null) mode = "normal";
        log("INFO", "Starting minecraft server version 1.21.4 (Mock)");
        log("INFO", "Mode: " + mode + ", args: " + String.join(" ", args));

        if ("fail-start".equals(mode)) {
            log("ERROR", "Simulated startup failure: missing configuration");
            System.exit(2);
            return;
        }

        saveWorld();
        log("INFO", "Preparing level \"world\"");
        log("INFO", "Preparing start region for dimension minecraft:overworld");

        if (!"no-done".equals(mode)) {
            log("INFO", "Done (0.4s)! For help, type \"help\"");
        }

        if ("crash".equals(mode)) {
            Thread.sleep(500);
            log("ERROR", "Simulated crash: watchdog detected server hang");
            System.exit(1);
            return;
        }

        try (BufferedReader reader = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8))) {
            String line;
            while ((line = reader.readLine()) != null) {
                String cmd = line.trim();
                if (cmd.isEmpty()) continue;
                log("INFO", "Console command received: " + cmd);
                if ("stop".equalsIgnoreCase(cmd)) {
                    if ("ignore-stop".equals(mode)) {
                        log("WARN", "Simulated hang: ignoring stop command");
                        continue;
                    }
                    log("INFO", "Stopping the server");
                    log("INFO", "Saving worlds");
                    Thread.sleep(300);
                    saveWorld();
                    log("INFO", "Saving players");
                    Thread.sleep(300);
                    log("INFO", "ThreadedAnvilChunkStorage: All dimensions are saved");
                    log("INFO", "Stopping server");
                    return;
                } else if ("list".equalsIgnoreCase(cmd)) {
                    log("INFO", "There are 0 of a max of 20 players online");
                } else {
                    log("INFO", "Unknown command, type \"help\"");
                }
            }
        }
        // stdin 关闭时保持运行（模拟真实服务端无控制台时不会自动退出）
        Thread.sleep(Long.MAX_VALUE);
    }
}
