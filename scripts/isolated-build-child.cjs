/* eslint-disable @typescript-eslint/no-require-imports -- Preload mutates the CommonJS exports used by Node's workers. */
const children = require("node:child_process");
const { realpathSync } = require("node:fs");
const { isAbsolute, resolve } = require("node:path");

// Next can fork Node for parts of its build. Keep the same network denial in each child
// and reject every other executable, including shells.
if (!process.permission || process.permission.has("net")) {
  throw new Error("El build aislado requiere que Node deniegue el acceso a la red.");
}
const node = realpathSync(process.execPath).toLowerCase();
const options = process.env.NODE_OPTIONS;
const spawn = children.ChildProcess.prototype.spawn;
children.ChildProcess.prototype.spawn = function (command) {
  if (!isAbsolute(command.file) || realpathSync(command.file).toLowerCase() !== node ||
      (command.cwd && resolve(command.cwd) !== process.cwd())) {
    throw new Error("El build aislado solo permite workers Node en la carpeta del proyecto.");
  }
  command.envPairs = command.envPairs.filter(pair => !pair.toUpperCase().startsWith("NODE_OPTIONS="));
  command.envPairs.push(`NODE_OPTIONS=${options}`);
  return spawn.call(this, command);
};
for (const method of ["spawnSync", "execSync", "execFileSync"]) {
  children[method] = () => { throw new Error("No se permiten comandos síncronos en el build aislado."); };
}
