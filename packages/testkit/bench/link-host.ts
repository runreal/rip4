// Dedicated synthetic relay process for client RSS measurements.
import { delayedLink } from "./link.ts";
const link = await delayedLink(Number(process.argv[2]), Number(process.argv[3]));
console.log(link.p4port);
process.stdin.resume();
process.stdin.once("end", () => {
  void link.close();
});
