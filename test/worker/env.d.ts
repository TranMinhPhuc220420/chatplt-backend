// Tells workers-types which module is the Worker entry, so `exports.default` is typed.
declare namespace Cloudflare {
  interface GlobalProps {
    mainModule: typeof import("../../src/index");
  }
}
