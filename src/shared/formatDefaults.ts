import { roleModelList, roleModelValueOf } from './schemas'
import type { FormatDefaults, FormatEntry, RoleModels } from './schemas'

export type { FormatDefaults }

export interface FormatDefaultsInput {
  models?: RoleModels
  style: string
  formatDefaults?: FormatDefaults
}

/**
 * SCP-78: copies a format's default `models` and `style` into a story or book, only where it leaves them unset, and records
 * what it copied in `formatDefaults` so the source can be shown. A marker of another format (stale defaults) is dropped first:
 * its roles and style are removed, roles the owner set stay. Pure and idempotent; never changes a role that holds an owner value.
 */
export function applyFormatDefaults(
  fmt: Pick<FormatEntry, 'id' | 'models' | 'style'> | undefined,
  current: FormatDefaultsInput
): { models?: RoleModels; style: string; formatDefaults?: FormatDefaults } {
  let models: RoleModels = { ...(current.models ?? {}) }
  let style = current.style
  let marker = current.formatDefaults
  if (marker && marker.format !== fmt?.id) {
    for (const r of marker.roles) delete models[r]
    if (marker.style) style = ''
    marker = undefined
  }
  const roles = new Set((marker?.roles ?? []).filter((r) => roleModelList(models[r]).length > 0))
  let styleFromFormat = !!marker?.style && style.trim() !== ''
  if (fmt) {
    for (const [role, v] of Object.entries(fmt.models ?? {})) {
      if (roleModelList(models[role]).length > 0) continue
      const value = roleModelValueOf(roleModelList(v))
      if (value === undefined) continue
      models[role] = value
      roles.add(role)
    }
    if (!style.trim() && fmt.style?.trim()) {
      style = fmt.style.trim()
      styleFromFormat = true
    }
  }
  models = Object.fromEntries(Object.entries(models).filter(([, v]) => roleModelList(v).length > 0))
  const out: { models?: RoleModels; style: string; formatDefaults?: FormatDefaults } = { style }
  if (Object.keys(models).length) out.models = models
  if (fmt && (roles.size > 0 || styleFromFormat)) out.formatDefaults = { format: fmt.id, roles: [...roles].sort(), style: styleFromFormat }
  return out
}
