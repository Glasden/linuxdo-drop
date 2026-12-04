// 只导出前端用到的 three.js 符号，esbuild 会把其余部分摇掉。新增用法时在这里补上，再跑 npm run vendor。
export {
  WebGLRenderer, Scene, PerspectiveCamera, Color, Vector2, Vector3, Quaternion, Matrix4, Object3D, Group,
  Mesh, InstancedMesh, BufferGeometry, BufferAttribute, LatheGeometry, PlaneGeometry, BoxGeometry, SphereGeometry,
  CylinderGeometry, CapsuleGeometry, TorusGeometry, CircleGeometry, ExtrudeGeometry, ShapeGeometry, Shape, Path, Euler,
  MeshPhysicalMaterial, MeshStandardMaterial, MeshBasicMaterial, SpriteMaterial, Sprite, Points, PointsMaterial,
  DirectionalLight, PointLight, PMREMGenerator, CanvasTexture, WebGLRenderTarget,
  SRGBColorSpace, NeutralToneMapping, ACESFilmicToneMapping, AgXToneMapping, PCFSoftShadowMap, PCFShadowMap, VSMShadowMap,
  AdditiveBlending, BackSide, FrontSide, DoubleSide, DynamicDrawUsage, LinearFilter, LinearMipmapLinearFilter, MathUtils, Fog,
} from 'three';
