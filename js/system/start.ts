// The program of the built-in objects: this runtime with the classes of js/system/ and nothing of
// the app's but its configuration.
const _startSystem = (config: SystemConfig): typeof _exports => {
  _config = config;
  _app = _SYSTEM;
  return _exports;
};
