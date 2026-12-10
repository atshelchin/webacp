// A stand-in agent login for tests (manage.mjs): it shows a link and a
// one-time code, asks for a code to be pasted, and remembers a good one in
// FAKE_LOGIN_FILE. `status` says whether it is signed in.
import fs from "node:fs";
import readline from "node:readline";

const file = process.env.FAKE_LOGIN_FILE;
if (process.argv[2] === "status") {
  const ok = fs.existsSync(file);
  console.log(ok ? "Logged in as tester" : "Not logged in");
  process.exit(0);
}
console.log("Follow these steps to sign in:\n");
console.log("1. Open this link: \x1b[94mhttps://login.example/device?flow=test\x1b[0m\n");
console.log("2. Enter this one-time code \x1b[90m(expires in 15 minutes)\x1b[0m\n   ABCD-EFGH\n");
process.stdout.write("Paste code here if prompted > ");
const rl = readline.createInterface({ input: process.stdin });
rl.once("line", (line) => {
  if (line.trim() === "good-code") {
    fs.writeFileSync(file, "yes");
    console.log("\nLogged in.");
    process.exit(0);
  }
  console.log("\nThat code is wrong.");
  process.exit(1);
});
