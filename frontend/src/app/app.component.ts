import { Component, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { SocketService } from './core/socket.service';
import { WebRtcService } from './core/webrtc.service';
import { TheaterComponent } from './theater/theater.component';

@Component({
  selector: 'wp-root',
  imports: [FormsModule, TheaterComponent],
  templateUrl: './app.component.html',
})
export class AppComponent {
  readonly socket = inject(SocketService);
  readonly rtc = inject(WebRtcService);
  readonly busy = signal(false);
  readonly error = signal('');
  readonly action = signal<'create' | 'join'>(new URLSearchParams(location.search).has('room') ? 'join' : 'create');
  name = '';
  code = new URLSearchParams(location.search).get('room')?.slice(0, 7) ?? '';

  async enter(): Promise<void> {
    if (!this.name.trim() || this.busy()) return;
    const joining = this.action() === 'join';
    const code = this.code.trim().toUpperCase();
    if (joining && !/^WP-?[A-Z0-9]{4}$/.test(code)) {
      this.error.set('Enter a room code in the format WP-4829.');
      return;
    }
    this.error.set('');
    this.busy.set(true);
    try {
      await this.socket.enter(this.name.trim(), joining ? code : undefined);
    } catch (error) {
      this.error.set(error instanceof Error ? error.message : 'Unable to enter the room.');
    } finally {
      this.busy.set(false);
    }
  }
}
