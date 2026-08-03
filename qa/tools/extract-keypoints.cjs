// Headless keypoint extraction — mirrors qa/harness.html letterbox pipeline:
// MoveNet SinglePose Lightning on 256x192 letterboxed frames at 10 fps,
// keypoints scaled to the production 480x360 onFrame space.
// Node 24 removed util.isNullOrUndefined; tfjs-node 4.x still calls it.
const nodeUtil = require('util');
if (!nodeUtil.isNullOrUndefined) nodeUtil.isNullOrUndefined = (v) => v == null;
const tf = require('@tensorflow/tfjs-node');
const poseDetection = require('@tensorflow-models/pose-detection');
const fs = require('fs');
const path = require('path');

(async () => {
  const detector = await poseDetection.createDetector(
    poseDetection.SupportedModels.MoveNet,
    { modelType: poseDetection.movenet.modelType.SINGLEPOSE_LIGHTNING },
  );
  const FPS = Number(process.env.FPS || 15);
  const dir = path.join(__dirname, process.env.FRAMES_DIR || 'frames2');
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.png') || f.endsWith('.jpg')).sort();
  const frames = [];
  for (let i = 0; i < files.length; i++) {
    const img = tf.node.decodeImage(fs.readFileSync(path.join(dir, files[i])), 3);
    const poses = await detector.estimatePoses(img);
    img.dispose();
    const tMs = Math.round(i * 1000 / FPS);
    if (poses[0] && poses[0].keypoints && poses[0].keypoints.length) {
      // production scaling: 256x192 → 480x360 (uniform 1.875x)
      frames.push([tMs, poses[0].keypoints.map((k) => [
        +(k.x * 480 / 256).toFixed(1), +(k.y * 360 / 192).toFixed(1), +(k.score ?? 0).toFixed(2),
      ])]);
    } else {
      frames.push([tMs, Array.from({ length: 17 }, () => [0, 0, 0])]);
    }
    if (i % 100 === 0) console.error(`frame ${i}/${files.length}`);
  }
  process.stdout.write(JSON.stringify(frames));
})();
