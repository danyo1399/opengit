import { DialogHost } from './Dialog'
import { MenuHost } from './Menu'
import { ToastHost } from './Toast'
import { TooltipHost } from './Tooltip'

/** Mounts the global overlays exactly once, at the root of the app. */
export function UiHost() {
  return (
    <>
      <TooltipHost />
      <DialogHost />
      <MenuHost />
      <ToastHost />
    </>
  )
}
