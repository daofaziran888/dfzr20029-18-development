<template>
  <div class="app-shell">
    <aside class="app-side">
      <h1 class="app-title">网络舆情智能预警平台</h1>
      <nav class="nav-list">
        <a class="nav-item nav-desk-link" href="/desk/index.html" data-testid="open-desk">近期复核台（键盘办理）</a>
        <RouterLink v-for="item in navItems" :key="item.path" :to="item.path" class="nav-item">
          {{ item.label }}
        </RouterLink>
      </nav>
    </aside>
    <main class="app-main">
      <header class="app-head">
        <span class="head-desc">采集多源舆情数据，用本地文本分类模型判断情感倾向与预警等级，低置信度转人工研判。</span>
      </header>
      <RouterView :key="$route.path" />
    </main>
  </div>
</template>

<script setup lang="ts">
const navItems = [{ label: "运营概览", path: "/" }, { label: "信息源管理", path: "/source" }, { label: "采集任务", path: "/crawl" }, { label: "舆情收录", path: "/inbox" }, { label: "情感模型", path: "/model" }, { label: "情感分析", path: "/predict" }, { label: "预警规则", path: "/rule" }, { label: "预警事件", path: "/alert" }, { label: "专题追踪", path: "/topic" }, { label: "人工研判", path: "/review" }, { label: "复核任务", path: "/task" }, { label: "标签字典", path: "/label" }, { label: "关键词库", path: "/keyword" }, { label: "舆情报告", path: "/report" }, { label: "趋势分析", path: "/trend" }, { label: "标注反馈", path: "/feedback" }, { label: "模型重训", path: "/retrain" }, { label: "敏感词管理", path: "/sensitive" }, { label: "竞品分析", path: "/compete" }, { label: "信源核验", path: "/verify" }, { label: "监控面板", path: "/dashboard" }]
</script>
