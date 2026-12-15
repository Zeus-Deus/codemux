import { definePlugin, LANDING_BACKDROP_AREA, type LandingBackdropProps } from "@codemux/sdk";
import { Backdrop } from "./Backdrop";

export default definePlugin({
  id: "thread-backdrop",
  name: "Thread backdrop",
  register(ctx) {
    const render = (props: LandingBackdropProps) => <Backdrop {...props} host={ctx.host} />;
    ctx.register({ id: "backdrop", area: LANDING_BACKDROP_AREA, render });
  },
});
