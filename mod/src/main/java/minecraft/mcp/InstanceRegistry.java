package minecraft.mcp;

import com.google.gson.Gson;
import com.google.gson.GsonBuilder;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.nio.file.attribute.PosixFilePermissions;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Instant;
import java.util.HexFormat;
import java.util.Set;

/** Publishes this running Minecraft instance to the local user-private registry for MCP discovery. */
final class InstanceRegistry {
    private static final Gson JSON = new GsonBuilder().setPrettyPrinting().create();
    private static final Set<String> GENERIC_DIRS = Set.of(
        "run", "runclient", "client", ".minecraft", "minecraft", "game", "instance", "instances"
    );

    private Path publishedFile;
    private boolean hookRegistered;

    private record Entry(
        int schemaVersion,
        String key,
        String name,
        String instanceId,
        String url,
        String token,
        long pid,
        String gameDir,
        String loader,
        String mcVersion,
        String modVersion,
        String startedAt
    ) { }

    static Path registryDir() {
        String prop = System.getProperty("minecraft_mcp.registryDir");
        if (prop != null && !prop.isBlank()) return Path.of(prop.trim());
        String env = System.getenv("MINECRAFT_MCP_REGISTRY_DIR");
        if (env != null && !env.isBlank()) return Path.of(env.trim());
        return Path.of(System.getProperty("user.home"), ".minecraft_mcp", "instances");
    }

    static Path canonicalize(Path path) {
        Path norm = path.toAbsolutePath().normalize();
        try { return norm.toRealPath(); }
        catch (IOException e) { return norm; }
    }

    static String deriveName(Path canonicalGameDir, String explicitName) {
        if (explicitName != null && !explicitName.isBlank()) {
            return sanitize(explicitName.trim());
        }
        int count = canonicalGameDir.getNameCount();
        for (int i = count - 1; i >= 0; i--) {
            String segment = canonicalGameDir.getName(i).toString();
            String lower = segment.toLowerCase();
            if (GENERIC_DIRS.contains(lower)) continue;
            if (i > 0 && canonicalGameDir.getName(i - 1).toString().equalsIgnoreCase("run")) {
                if (i >= 2) {
                    return sanitize(canonicalGameDir.getName(i - 2).toString() + "-" + segment);
                }
            }
            return sanitize(segment);
        }
        return "minecraft";
    }

    static String computeKey(Path canonicalGameDir, String name) {
        String posix = canonicalGameDir.toString().replace('\\', '/');
        String hash = sha256Hex(posix).substring(0, 8);
        return sanitize(name) + "-" + hash;
    }

    private static String sanitize(String raw) {
        String cleaned = raw.replaceAll("[^A-Za-z0-9._-]+", "-").replaceAll("^-+|-+$", "");
        if (cleaned.isEmpty()) cleaned = "minecraft";
        return cleaned.length() > 64 ? cleaned.substring(0, 64) : cleaned;
    }

    private static String sha256Hex(String input) {
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256").digest(input.getBytes(StandardCharsets.UTF_8));
            return HexFormat.of().formatHex(digest);
        } catch (NoSuchAlgorithmException e) {
            throw new AssertionError(e);
        }
    }

    synchronized void publish(Bridge.InstanceInfo info, int boundPort, String token, String modVersion) throws IOException {
        Path dir = registryDir();
        Files.createDirectories(dir);
        try { Files.setPosixFilePermissions(dir, PosixFilePermissions.fromString("rwx------")); }
        catch (UnsupportedOperationException ignored) { }

        Path target = dir.resolve(info.key() + ".json");
        if (publishedFile != null && !publishedFile.equals(target)) {
            try { Files.deleteIfExists(publishedFile); } catch (IOException ignored) { }
        }

        Entry entry = new Entry(
            1,
            info.key(),
            info.name(),
            info.instanceId(),
            "http://127.0.0.1:" + boundPort + "/",
            token,
            info.pid(),
            info.gameDir(),
            info.loader(),
            info.mcVersion(),
            modVersion,
            Instant.now().toString()
        );

        Path tmp = Files.createTempFile(dir, info.key() + "-", ".tmp");
        try {
            try { Files.setPosixFilePermissions(tmp, PosixFilePermissions.fromString("rw-------")); }
            catch (UnsupportedOperationException ignored) { }
            Files.writeString(tmp, JSON.toJson(entry), StandardCharsets.UTF_8);
            try { Files.move(tmp, target, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE); }
            catch (AtomicMoveNotSupportedException e) { Files.move(tmp, target, StandardCopyOption.REPLACE_EXISTING); }
        } finally {
            Files.deleteIfExists(tmp);
        }
        publishedFile = target;
        if (!hookRegistered) {
            hookRegistered = true;
            Runtime.getRuntime().addShutdownHook(new Thread(this::unregister, "minecraft-mcp-registry-cleanup"));
        }
    }

    synchronized void unregister() {
        if (publishedFile != null) {
            try { Files.deleteIfExists(publishedFile); } catch (IOException ignored) { }
            publishedFile = null;
        }
    }
}
