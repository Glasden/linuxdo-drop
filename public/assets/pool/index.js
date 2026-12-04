// 胶囊池 / 扭蛋机入口：能用 WebGL 就加载 three.js 渲染，否则退到 2D。
// three.js 只在这里被动态加载，页面文字不必等它。
export async function loadPool({ quality } = {}) {
  if (quality !== '2d' && window.WebGL2RenderingContext) {
    try {
      const [{ createStage }, { GachaView }] = await Promise.all([import('./stage.js'), import('./gacha.js')]);
      const stage = createStage({ quality });
      stage.Gacha = GachaView;           // style: 'gacha' 的活动用扭蛋机视图
      stage.is3d = true;
      return stage;
    } catch (e) {
      console.warn('WebGL 不可用，使用 2D 渲染', e);
    }
  }
  const { createFlat } = await import('./flat.js');
  return createFlat();
}
