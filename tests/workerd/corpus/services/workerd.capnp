using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "gateway", worker = (
      modules = [(name = "index.js", esModule = embed "index.js")],
      compatibilityDate = "2026-12-01",
      compatibilityFlags = ["service_binding_extra_handlers"],
      bindings = [
        (name = "AUTH", service = (name = "auth", props = (json = "{\"role\":\"reader\"}"))),
        (name = "ADMIN", service = (name = "auth", entrypoint = "Admin", props = (json = "{\"role\":\"admin\"}"))),
        (name = "LOG", durableObjectNamespace = (className = "Log", serviceName = "auth")),
      ],
    )),
    (name = "auth", worker = (
      modules = [(name = "index.js", esModule = embed "service/index.js")],
      compatibilityDate = "2026-12-01",
      bindings = [(name = "WHO", text = "auth")],
      durableObjectNamespaces = [(className = "Log", uniqueKey = "service-log", enableSql = true)],
      durableObjectStorage = (inMemory = void),
    )),
  ],
  sockets = [(name = "http", service = "gateway")],
);
