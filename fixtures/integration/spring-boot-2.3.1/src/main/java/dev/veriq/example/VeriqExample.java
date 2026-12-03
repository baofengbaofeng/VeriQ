package dev.veriq.example;

import java.util.Collections;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

/**
 * This entry point fixedly demonstrates the HTTP integration style of Spring Boot 2.3.1; by default it listens only on
 * the local machine and forbids framework startup diagnostics from leaking environment configuration.
 * It is a business example under test, not the VeriQ control service or a new execution engine.
 * Business, fixture, and maintenance tokens are supplied by the external environment, and startup is refused when they
 * are not configured.
 * It connects to no customer business database and contains no real business calls such as payments or orders.
 * Maven dependencies belong only to this independent example and are not added to the main repository's dependency
 * lock.
 */
@SpringBootApplication
public class VeriqExample {
    /**
     * Overrides the default loopback address through an external port; non-local deployments must have the operator set
     * up controlled networking and a TLS proxy. Startup never reads or prints any token value, and it never
     * automatically schedules maintenance requests or business execution.
     */
    public static void main(String[] args) {
        SpringApplication app = new SpringApplication(VeriqExample.class);
        app.setDefaultProperties(Collections.singletonMap("server.address", "127.0.0.1"));
        app.run(args);
    }
}
