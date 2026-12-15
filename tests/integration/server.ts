import { RestateContainer } from "@restatedev/restate-sdk-testcontainers";

export const testServer = {
  serviceEndpointAccess: "docker-host" as const,
  container: () => new RestateContainer("1.8.1").alwaysReplay(),
};
