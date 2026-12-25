export default defineEventHandler(() => {
  return {
    ok: true,
    tool: 'uomcap',
    stage: 'P0',
    version: '0.1.0',
    features: {
      core: true,
      fetch: false,
      web: true,
      compare: false,
    },
  };
});
