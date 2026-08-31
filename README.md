# Wingspan

一个用浏览器摄像头姿态控制的低多边形滑翔机实验。展开双臂完成 T-Pose 校准后，手臂倾斜控制转弯，双手整体升降控制爬升与俯冲。

## 运行

```bash
npm install
npm run dev
```

打开终端中显示的本地地址。摄像头只能在 `localhost` 或 HTTPS 安全来源中使用。

## 操作

- 摄像头：保持 T-Pose 约 0.7 秒完成校准。
- 姿态控制：倾斜双臂转弯，双手抬高爬升、放低俯冲。
- 键鼠模式：鼠标控制方向，或使用 `W/S` 俯仰、`A/D` 转弯。
- `R`：重新校准；`Esc`：暂停或继续。

## 技术结构

- Vite + TypeScript
- Three.js：带溪流、草甸、林地与岩层的低多边形山谷，以及滑翔机、跟随相机和航标环
- MediaPipe Pose Landmarker：25Hz 本地姿态识别
- Web Audio API：程序化风声与得分提示音

摄像头视频不会上传。MediaPipe 的 WASM 与轻量姿态模型会在首次启用摄像头时从官方/CDN 地址加载。

## 构建

```bash
npm run build
npm run preview
```
