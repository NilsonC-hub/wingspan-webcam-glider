export class FlightAudio {
  private context: AudioContext | null = null;
  private wind: AudioBufferSourceNode | null = null;
  private windFilter: BiquadFilterNode | null = null;
  private windGain: GainNode | null = null;
  private master: GainNode | null = null;
  private enabled = true;

  async start(): Promise<void> {
    if (!this.context) {
      this.context = new AudioContext();
      this.master = this.context.createGain();
      this.master.gain.value = 0.7;
      this.master.connect(this.context.destination);

      const frameCount = this.context.sampleRate * 2;
      const buffer = this.context.createBuffer(1, frameCount, this.context.sampleRate);
      const data = buffer.getChannelData(0);
      let brown = 0;
      for (let i = 0; i < frameCount; i += 1) {
        const white = Math.random() * 2 - 1;
        brown = (brown + 0.025 * white) / 1.025;
        data[i] = brown * 3.2;
      }

      this.wind = this.context.createBufferSource();
      this.wind.buffer = buffer;
      this.wind.loop = true;

      this.windFilter = this.context.createBiquadFilter();
      this.windFilter.type = 'bandpass';
      this.windFilter.frequency.value = 520;
      this.windFilter.Q.value = 0.55;

      this.windGain = this.context.createGain();
      this.windGain.gain.value = 0.025;
      this.wind.connect(this.windFilter).connect(this.windGain).connect(this.master);
      this.wind.start();
    }

    if (this.context.state === 'suspended') {
      await this.context.resume();
    }
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!this.context || !this.master) return;
    this.master.gain.setTargetAtTime(enabled ? 0.7 : 0, this.context.currentTime, 0.04);
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  update(speedNormalized: number, turnAmount: number): void {
    if (!this.context || !this.windFilter || !this.windGain) return;
    const now = this.context.currentTime;
    const speed = Math.max(0, Math.min(1, speedNormalized));
    this.windFilter.frequency.setTargetAtTime(330 + speed * 620 + Math.abs(turnAmount) * 90, now, 0.08);
    this.windGain.gain.setTargetAtTime(0.018 + speed * 0.045, now, 0.12);
  }

  gate(combo = 1): void {
    if (!this.context || !this.master || !this.enabled) return;
    const now = this.context.currentTime;
    const base = 440 * Math.pow(2, Math.min(combo - 1, 6) / 12);

    [0, 0.075].forEach((offset, index) => {
      if (!this.context || !this.master) return;
      const oscillator = this.context.createOscillator();
      const gain = this.context.createGain();
      oscillator.type = index === 0 ? 'sine' : 'triangle';
      oscillator.frequency.setValueAtTime(base * (index === 0 ? 1 : 1.5), now + offset);
      oscillator.frequency.exponentialRampToValueAtTime(base * 1.16, now + offset + 0.22);
      gain.gain.setValueAtTime(0.0001, now + offset);
      gain.gain.exponentialRampToValueAtTime(0.13 / (index + 1), now + offset + 0.018);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + offset + 0.36);
      oscillator.connect(gain).connect(this.master);
      oscillator.start(now + offset);
      oscillator.stop(now + offset + 0.38);
    });
  }

  miss(): void {
    if (!this.context || !this.master || !this.enabled) return;
    const now = this.context.currentTime;
    const oscillator = this.context.createOscillator();
    const gain = this.context.createGain();
    oscillator.type = 'sine';
    oscillator.frequency.setValueAtTime(150, now);
    oscillator.frequency.exponentialRampToValueAtTime(92, now + 0.2);
    gain.gain.setValueAtTime(0.055, now);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.24);
    oscillator.connect(gain).connect(this.master);
    oscillator.start(now);
    oscillator.stop(now + 0.25);
  }

  dispose(): void {
    this.wind?.stop();
    void this.context?.close();
    this.context = null;
  }
}
