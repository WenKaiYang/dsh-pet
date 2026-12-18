/**
 * 飞行倾斜：把速度换算成身体角度，写到前台视频的 transform 上。
 *
 * 与浏览器半侧的倾斜驱动同构：站直角与回正曲线都取 shared-core，
 * 两端只差传感器——桌面没有陀螺仪，重力恒竖直，站直角恒为 0°。
 * 飞行段锁定起飞瞬间的姿态（角动量守恒），不按速度方向取角。
 * 不负责位置（归抛掷驱动）与压扁（归 startSquash）：三处写 transform 都走 S.petTransform，
 * 谁写都带上当前角度，否则后写的一方会把倾斜抹掉。
 * 不变量：同一时刻最多一条回正帧；挤压逐帧写 transform 期间本模块只记角度、不写样式。
 * @module dsh-pet/runtime/electron-helper/sprite-tilt
 */
'use strict';

Object.assign(PetSprite.prototype, {
  /** 前台视频元素：A/B 槽哪个在播就取哪个。 */
  tiltTarget() {
    return this.front === 0 ? this.videoA : this.videoB;
  },

  /** 站直角（°）：头朝重力反方向。桌面的重力恒竖直，所以恒为 0°。 */
  uprightTiltDeg() {
    const gravity = (this.physics && this.physics.gravity) || 0;
    return S.uprightTiltDeg(0, gravity);
  },

  /** 写一次倾斜：挤压在逐帧写同一属性时让位，等它的帧按 this.tiltDeg 带上去。 */
  applyTilt(deg) {
    this.tiltDeg = deg;
    if (this.squashRef !== null) return;
    const el = this.tiltTarget();
    if (!el) return;
    el.style.transform = S.petTransform({ facing: this.facing, tiltDeg: deg });
  },

  /**
   * 飞行每帧更新姿态。
   *
   * @param {boolean} resting - 物理已判定静止；真时改为回正，否则保持起飞瞬间的姿态。
   */
  updateTilt(resting) {
    // 开关关掉：姿态恒为直立，配置改了下次保存重载后生效。
    if (this.physics && this.physics.flightTilt === false) {
      this.stopTilt();
      this.applyTilt(0);
      return;
    }
    // 落定：交给回正缓动，姿态从起飞基准慢慢站回站直角。
    if (resting) {
      this.recoverTilt();
      return;
    }
    // 飞行段保持起飞瞬间的姿态：角动量守恒下没有外力矩，宠物不该在空中自己歪。
    // 速度不参与取角——跟着速度方向取角会让顶点处姿态突变。
    this.stopTilt();
    if (this.flightBase === null) this.flightBase = this.tiltDeg;
    this.applyTilt(this.flightBase);
  },

  /** 停飞或静止后缓动回站直角；已在回正中或已到位时无副作用。 */
  recoverTilt() {
    this.flightBase = null; // 下次起飞重新取基准
    if (this.tiltRef !== null) return;
    if (this.tiltDeg === this.uprightTiltDeg()) return;
    const token = ++this.tiltToken;
    this.tiltLast = performance.now();
    const step = () => {
      if (this.tiltToken !== token) return;
      const now = performance.now();
      const dt = Math.min((now - this.tiltLast) / 1000, S.MAX_STEP_DT);
      this.tiltLast = now;
      const target = this.uprightTiltDeg();
      this.applyTilt(S.easeTiltDeg(this.tiltDeg, target, dt));
      if (this.tiltDeg === target) {
        this.tiltRef = null;
        return;
      }
      this.tiltRef = requestAnimationFrame(step);
    };
    this.tiltRef = requestAnimationFrame(step);
  },

  /** 取消回正帧：重新起飞时用，避免旧曲线把角度往回拽。 */
  stopTilt() {
    this.tiltToken++;
    if (this.tiltRef !== null) {
      cancelAnimationFrame(this.tiltRef);
      this.tiltRef = null;
    }
  },
});
