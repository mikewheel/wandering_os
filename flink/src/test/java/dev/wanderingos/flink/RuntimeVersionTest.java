package dev.wanderingos.flink;

import org.apache.flink.runtime.util.EnvironmentInformation;
import org.junit.jupiter.api.Test;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * The Managed Flink runtime that the Flink stack declares runs the Flink version the job is built
 * against. backend-ci checks the same pair from the stack's side, in the infra synth test.
 */
class RuntimeVersionTest {

    private static final Path FLINK_STACK = Path.of("../infra/lib/flink-stack.ts");

    @Test
    void theStackRunsTheFlinkVersionOnTheClasspath() throws IOException {
        Matcher runtime = Pattern.compile("runtimeEnvironment: '(FLINK-\\d+_\\d+)'")
                .matcher(Files.readString(FLINK_STACK));
        assertTrue(runtime.find(), "no runtimeEnvironment in " + FLINK_STACK);

        String[] version = EnvironmentInformation.getVersion().split("\\.");
        assertEquals("FLINK-" + version[0] + "_" + version[1], runtime.group(1),
                "runtime in " + FLINK_STACK + " for Flink " + EnvironmentInformation.getVersion());
    }
}
