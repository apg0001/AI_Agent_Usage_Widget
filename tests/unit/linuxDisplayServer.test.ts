import { describe, expect, it } from "vitest";
import { planX11Relaunch } from "../../src/main/linuxDisplayServer";

const base = {
  platform: "linux",
  isPackaged: true,
  env: { XDG_SESSION_TYPE: "wayland", WAYLAND_DISPLAY: "wayland-0", DISPLAY: ":0" },
  argv: ["/opt/GigaCharge/gigacharge", "--hidden"],
  execPath: "/opt/GigaCharge/gigacharge"
};

describe("리눅스 표시 서버 선택", () => {
  it("Wayland 세션이면 XWayland로 다시 띄운다", () => {
    expect(planX11Relaunch(base)).toEqual({
      execPath: "/opt/GigaCharge/gigacharge",
      args: ["--hidden", "--ozone-platform=x11"]
    });
  });

  it("AppImage는 원본 파일을 다시 실행한다", () => {
    const plan = planX11Relaunch({ ...base, env: { ...base.env, APPIMAGE: "/home/me/GigaCharge.AppImage" } });
    expect(plan?.execPath).toBe("/home/me/GigaCharge.AppImage");
  });

  it("이미 지정했거나 X11이거나 다른 OS면 그대로 둔다", () => {
    expect(planX11Relaunch({ ...base, argv: [...base.argv, "--ozone-platform=x11"] })).toBeNull();
    expect(planX11Relaunch({ ...base, argv: [...base.argv, "--ozone-platform=wayland"] })).toBeNull();
    expect(planX11Relaunch({ ...base, env: { XDG_SESSION_TYPE: "x11", DISPLAY: ":0" } })).toBeNull();
    expect(planX11Relaunch({ ...base, env: { XDG_SESSION_TYPE: "wayland", WAYLAND_DISPLAY: "wayland-0" } })).toBeNull();
    expect(planX11Relaunch({ ...base, platform: "win32" })).toBeNull();
    expect(planX11Relaunch({ ...base, isPackaged: false })).toBeNull();
  });
});
