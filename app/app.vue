<template>
  <div class="shell">
    <header>
      <h1>UOM 适飞地图工作台</h1>
      <p class="muted">P2 骨架：登录 / 抓取任务 / 预览 / 对比 / 归档 / 导出</p>
    </header>

    <main>
      <section class="card">
        <h2>当前阶段</h2>
        <p>核心（P0）已可用：</p>
        <pre>node src/cli.ts selftest
node src/cli.ts demo ./data/demo.uomcap
node src/cli.ts export ./data/demo.uomcap ./data/out/demo.zip --format drone-pack</pre>
        <p class="muted">
          抓取（P1）与工作台页面（P2）尚未启用；本页仅用于确认 Nuxt 运行环境。
          安装依赖：<code>npm install</code>，启动：<code>npm run web</code>。
        </p>
      </section>

      <section class="card">
        <h2>健康检查</h2>
        <pre>{{ health }}</pre>
      </section>
    </main>
  </div>
</template>

<script setup lang="ts">
const { data: health } = await useFetch('/api/health');
</script>

<style>
.shell { max-width: 880px; margin: 0 auto; padding: 24px; font-family: system-ui, sans-serif; }
header h1 { margin: 0 0 4px; }
.muted { color: #6b7280; }
.card { border: 1px solid #e5e7eb; border-radius: 12px; padding: 16px; margin: 16px 0; }
pre { background: #f9fafb; padding: 12px; border-radius: 8px; overflow: auto; }
code { background: #f3f4f6; padding: 1px 4px; border-radius: 4px; }
</style>
