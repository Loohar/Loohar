export function posRegisterDrawer(config) {
  const id = config?.shift ? config.shift.cashDrawerId : config?.device?.cashDrawerId;
  return (id && config?.cashDrawers?.find((drawer) => drawer.id === id)) || null;
}
