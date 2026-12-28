import Mocha from "mocha";
import * as path from "node:path";

export function run(): Promise<void> {
  const mocha = new Mocha({ ui: "tdd", timeout: 600_000, color: false, grep: process.env.FW_TEST_GREP || undefined });
  mocha.addFile(path.join(__dirname, process.env.FW_SIM_WINDOW ? "windows.test.js" : "world.test.js"));
  return new Promise((resolve, reject) => {
    mocha.run((failures) => (failures ? reject(new Error(`${failures} test(s) failed`)) : resolve()));
  });
}
