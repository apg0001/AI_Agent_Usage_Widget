export type X11RelaunchInput = {
  platform: string;
  isPackaged: boolean;
  env: Record<string, string | undefined>;
  argv: string[];
  execPath: string;
};

export type X11RelaunchPlan = {
  execPath: string;
  args: string[];
};

/**
 * Electron은 리눅스 Wayland 세션에서 Wayland로 직접 뜬다. Wayland는 앱이 창 위치를 정하지
 * 못하게 하므로 트레이 패널이 트레이 근처가 아니라 컴포지터가 고른 화면 가운데에 열린다.
 * 표시 서버는 메인 스크립트가 실행되기 전에 정해져 app.commandLine으로는 바꿀 수 없으니,
 * --ozone-platform=x11을 붙여 XWayland로 한 번 다시 띄운다.
 *
 * 사용자가 --ozone-platform을 직접 넘겼거나 이미 X11 세션이면 건드리지 않는다. 개발 실행은
 * 개발 서버와 함께 묶여 있어 다시 띄우지 않는다.
 */
export function planX11Relaunch(input: X11RelaunchInput): X11RelaunchPlan | null {
  const { platform, isPackaged, env, argv } = input;
  if (platform !== "linux" || !isPackaged) {
    return null;
  }
  const isWayland = env.XDG_SESSION_TYPE === "wayland" || Boolean(env.WAYLAND_DISPLAY);
  if (!isWayland || !env.DISPLAY) {
    // XWayland가 없으면(DISPLAY 없음) X11로 띄울 수 없으니 Wayland 그대로 둔다.
    return null;
  }
  if (argv.some((arg) => arg === "--ozone-platform" || arg.startsWith("--ozone-platform="))) {
    return null;
  }

  // AppImage는 실행 중에만 마운트되는 임시 경로에서 돌기 때문에, 이 프로세스가 끝나면
  // 사라지는 execPath 대신 원본 AppImage 파일을 다시 실행해야 한다.
  return {
    execPath: env.APPIMAGE || input.execPath,
    args: [...argv.slice(1), "--ozone-platform=x11"]
  };
}
