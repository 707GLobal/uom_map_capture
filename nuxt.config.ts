export default defineNuxtConfig({
  compatibilityDate: '2025-01-01',
  devtools: { enabled: false },
  ssr: true,
  app: {
    head: {
      title: 'UOM 适飞地图工作台',
      meta: [{ name: 'viewport', content: 'width=device-width, initial-scale=1' }],
    },
  },
  runtimeConfig: {
    // 服务端私有配置：P2 接入 UOM 登录/token 时使用，不下发浏览器
    uomBase: 'https://uom.caac.gov.cn',
    dataDir: process.env.UOMCAP_DATA_DIR || './data',
  },
});
