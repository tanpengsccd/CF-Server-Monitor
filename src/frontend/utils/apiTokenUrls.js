export const getApiTokenUrls = (origin) => {
  const root = new URL(origin).origin
  return {
    root,
    rest: `${root}/api/v1/servers`,
    mcp: `${root}/mcp`
  }
}
