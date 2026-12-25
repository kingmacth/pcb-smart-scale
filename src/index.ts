export const PANEL_ID = 'pcb-smart-scale-panel';
export const BUSY_KEY = 'pcbSmartScaleBusy';

export function activate(): void {}

export async function openScale(): Promise<boolean> {
  if (await eda.sys_IFrame.isIFrameAlreadyExist(PANEL_ID)) return eda.sys_IFrame.showIFrame(PANEL_ID);
  await eda.sys_Storage.setExtensionUserConfig(BUSY_KEY, false);
  const opened = await eda.sys_IFrame.openIFrame('/iframe/panel.html', 1080, 780, PANEL_ID, {
    title: 'PCB 智能缩放',
    maximizeButton: true,
    grayscaleMask: false,
    onBeforeCloseCallFn: () => eda.sys_Storage.getExtensionUserConfig(BUSY_KEY) !== true,
  });
  if (!opened) throw Error('无法打开 PCB 智能缩放面板');
  return opened;
}
