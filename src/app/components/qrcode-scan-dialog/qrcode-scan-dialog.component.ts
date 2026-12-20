import {
  ChangeDetectionStrategy,
  Component,
  inject,
  signal,
  ViewChild,
  ElementRef,
  AfterViewInit,
  OnDestroy,
} from '@angular/core';
import { MatDialogRef } from '@angular/material/dialog';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { rearCamera, QRCamera, QRCanvas, frameLoop } from 'qr/dom.js';
import { nip19 } from 'nostr-tools';
import { UtilitiesService } from '../../services/utilities.service';
import { LoggerService } from '../../services/logger.service';
import { MaterialCustomDialogComponent } from '../material-custom-dialog/material-custom-dialog.component';
import { looksLikeInviteLink, normalizeInviteLinkCandidate } from '../../services/concord/concord-invite';

@Component({
  selector: 'app-qrcode-scan-dialog',
  templateUrl: './qrcode-scan-dialog.component.html',
  styleUrls: ['./qrcode-scan-dialog.component.scss'],
  imports: [MaterialCustomDialogComponent, MatButtonModule, MatIconModule],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class
  QrcodeScanDialogComponent implements AfterViewInit, OnDestroy {
  readonly dialogRef = inject(MatDialogRef<QrcodeScanDialogComponent>);
  private utilities = inject(UtilitiesService);
  private logger = inject(LoggerService);

  @ViewChild('videoElement', { static: false })
  videoElement!: ElementRef<HTMLVideoElement>;
  @ViewChild('canvasElement', { static: false })
  canvasElement!: ElementRef<HTMLCanvasElement>;

  availableCameras = signal<{ deviceId: string; label: string }[]>([]);
  currentCameraIndex = signal<number>(0);
  currentDevice = signal<{ deviceId: string; label: string } | null>(null);
  isScanning = signal<boolean>(false);
  errorMessage = signal<string>('');

  private destroyed = false;
  private camera: QRCamera | null = null;
  private qrCanvas: QRCanvas | null = null;
  private frameLoopCancel: (() => void) | null = null;

  async ngAfterViewInit() {
    // Add a small delay to ensure the dialog is fully rendered
    setTimeout(async () => {
      try {
        if (!this.destroyed) await this.initializeCamera();
      } catch (error) {
        this.logger.error('Failed to initialize camera:', error);

        // Provide more specific error messages
        if (error instanceof Error) {
          if (error.name === 'NotAllowedError') {
            this.errorMessage.set(
              'Camera access denied. Please allow camera permissions and try again.'
            );
          } else if (error.name === 'NotFoundError') {
            this.errorMessage.set('No camera found. Please ensure a camera is connected.');
          } else if (error.name === 'NotSupportedError') {
            this.errorMessage.set('Camera not supported in this browser.');
          } else if (error.name === 'NotReadableError') {
            this.errorMessage.set(
              'Camera is already in use by another application. Close other apps using the camera and try a different camera below.'
            );
          } else {
            this.errorMessage.set(`Camera error: ${error.message}`);
          }
        } else {
          this.errorMessage.set(
            'Failed to access camera. Please ensure camera permissions are granted.'
          );
        }

        // Try to list available cameras even if initialization failed
        try {
          await this.listAvailableCameras();
        } catch (listError) {
          this.logger.error('Failed to list cameras:', listError);
        }
      }
    }, 100);
  }

  ngOnDestroy() {
    this.destroyed = true;
    this.stopScanning();
  }

  private async listAvailableCameras(): Promise<{ deviceId: string; label: string }[]> {
    try {
      // Get available media devices without initializing a camera
      const devices = await navigator.mediaDevices.enumerateDevices();
      const videoDevices = devices
        .filter(device => device.kind === 'videoinput')
        .map(device => ({
          deviceId: device.deviceId,
          label: device.label || `Camera ${devices.indexOf(device) + 1}`,
        }));

      this.availableCameras.set(videoDevices);
      this.logger.debug('Available cameras (fallback):', videoDevices);
      return videoDevices;
    } catch (error) {
      this.logger.error('Failed to enumerate devices:', error);
      return [];
    }
  }

  private async initializeCamera() {
    try {
      const video = this.videoElement.nativeElement;
      const canvas = this.canvasElement.nativeElement;

      // Initialize QR canvas
      this.qrCanvas = new QRCanvas(
        { overlay: canvas },
        {
          overlayMainColor: 'rgba(0, 255, 0, 0.2)',
          overlayFinderColor: 'rgba(0, 0, 255, 0.4)',
          overlaySideColor: 'rgba(0, 0, 0, 0.3)',
          overlayTimeout: 2000,
          cropToSquare: true
        }
      );

      const camera = await this.initializeCameraWithRetry(video);
      if (this.destroyed) {
        camera.stop();
        return;
      }
      this.camera = camera;
      const devices = await camera.listDevices();
      if (this.camera !== camera) return;

      this.availableCameras.set(devices);
      const stream = video.srcObject;
      const activeId = stream instanceof MediaStream ? stream.getVideoTracks()[0]?.getSettings().deviceId : undefined;
      const index = Math.max(0, devices.findIndex(device => device.deviceId === activeId));
      this.currentCameraIndex.set(index);
      this.currentDevice.set(devices[index] ?? null);
      this.startScanning();
    } catch (error) {
      this.logger.error('Error in initializeCamera:', error);
      throw error;
    }
  }

  private async initializeCameraWithRetry(video: HTMLVideoElement, maxRetries = 3): Promise<QRCamera> {
    let lastError: Error | null = null;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        // If this is a retry, wait a bit before trying again
        if (attempt > 1) {
          await new Promise(resolve => setTimeout(resolve, 1000 * attempt));
        }

        if (this.destroyed) break;
        return await rearCamera(video);
      } catch (error) {
        lastError = error as Error;

        // If it's a NotReadableError, try to list available devices and suggest switching
        if (error instanceof Error && error.name === 'NotReadableError') {
          await this.listAvailableCameras();
        }

        // Don't retry for permission errors
        if (error instanceof Error && error.name === 'NotAllowedError') {
          throw error;
        }
      }
    }

    // If all retries failed, throw the last error
    throw lastError || new Error('Camera initialization failed after multiple attempts');
  }

  private startScanning() {
    if (!this.camera || !this.qrCanvas) {
      this.logger.error('Cannot start scanning: camera or canvas not available');
      return;
    }

    this.isScanning.set(true);
    this.logger.info('QR scanning started');

    const video = this.videoElement.nativeElement;
    const camera = this.camera;
    const canvas = this.qrCanvas;
    let reading = false;
    this.frameLoopCancel = frameLoop(async () => {
      if (reading || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return;

      reading = true;
      try {
        const result = await camera.readFrame(canvas, true);
        if (this.camera !== camera) return;

        const text = Array.isArray(result) ? result.find(value => typeof value === 'string') : result;
        if (text) this.onScanSuccess(text);
      } catch (error) {
        this.logger.error('Frame scanning error:', error);
      } finally {
        reading = false;
      }
    }, video);
  }

  private stopScanning() {
    this.isScanning.set(false);

    if (this.frameLoopCancel) {
      this.frameLoopCancel();
      this.frameLoopCancel = null;
    }

    if (this.camera) {
      this.camera.stop();
      this.camera = null;
    }
  }

  private onScanSuccess(result: string) {
    // Process the scanned result to handle different Nostr entity formats
    const processedResult = this.processScannedResult(result);

    this.stopScanning();
    this.dialogRef.close(processedResult);
  }

  /**
   * Process scanned QR code result to handle different Nostr entity formats
   */
  private processScannedResult(rawResult: string): string {
    if (!rawResult || typeof rawResult !== 'string') {
      return rawResult;
    }

    const trimmedResult = rawResult.trim();

    const inviteLink = normalizeInviteLinkCandidate(trimmedResult);
    if (looksLikeInviteLink(inviteLink)) {
      this.logger.debug('Found Concord invite link');
      return inviteLink;
    }

    // Handle different formats of Nostr entities

    // 1. Handle "nostr:" prefixed URIs (standard format)
    if (trimmedResult.startsWith('nostr:')) {
      const entity = trimmedResult.substring(6); // Remove "nostr:" prefix
      return this.normalizeNostrEntity(entity);
    }

    // 2. Handle direct Nostr entities (npub, nprofile, note, nevent, naddr, etc.)
    if (this.isNostrEntity(trimmedResult)) {
      return this.normalizeNostrEntity(trimmedResult);
    }

    // 3. Handle other special formats
    if (trimmedResult.startsWith('bunker://') ||
      trimmedResult.startsWith('nostr+walletconnect://') ||
      trimmedResult.startsWith('web+nostr+walletconnect://') ||
      trimmedResult.startsWith('nostr+')) {
      return trimmedResult;
    }

    // 4. Check if it's a raw hex pubkey
    if (this.utilities.isValidHexPubkey(trimmedResult)) {
      this.logger.debug('Found raw hex pubkey, converting to npub');
      return this.utilities.getNpubFromPubkey(trimmedResult);
    }

    // Return as-is if no special processing needed
    this.logger.debug('No special processing needed, returning as-is');
    return trimmedResult;
  }

  /**
   * Check if a string is a Nostr entity
   */
  private isNostrEntity(value: string): boolean {
    return (
      value.startsWith('npub') ||
      value.startsWith('nprofile') ||
      value.startsWith('nevent') ||
      value.startsWith('note') ||
      value.startsWith('naddr') ||
      value.startsWith('nsec')
    );
  }

  /**
   * Normalize a Nostr entity to ensure it's in the correct format
   */
  private normalizeNostrEntity(entity: string): string {
    try {
      // Validate the entity by trying to decode it
      if (entity.startsWith('npub') || entity.startsWith('nprofile')) {
        const decoded = nip19.decode(entity);
        if (decoded.type === 'npub' || decoded.type === 'nprofile') {
          return entity;
        }
      } else if (entity.startsWith('note') || entity.startsWith('nevent')) {
        const decoded = nip19.decode(entity);
        if (decoded.type === 'note' || decoded.type === 'nevent') {
          return entity;
        }
      } else if (entity.startsWith('naddr')) {
        const decoded = nip19.decode(entity);
        if (decoded.type === 'naddr') {
          return entity;
        }
      }

      return entity;
    } catch {
      return entity; // Return as-is if validation fails
    }
  }

  async switchCamera() {
    const cameras = this.availableCameras();
    if (cameras.length <= 1 || !this.camera) return;

    const nextIndex = (this.currentCameraIndex() + 1) % cameras.length;
    const nextCamera = cameras[nextIndex];

    try {
      await this.camera.setDevice(nextCamera.deviceId);
      this.currentCameraIndex.set(nextIndex);
      this.currentDevice.set(nextCamera);
    } catch (error) {
      this.logger.error('Failed to switch camera:', error);
      this.errorMessage.set('Failed to switch camera');
    }
  }

  async tryDifferentCamera(deviceId?: string) {
    this.errorMessage.set('');

    try {
      this.stopScanning();
      if (!deviceId) {
        await this.initializeCamera();
        return;
      }

      const camera = new QRCamera(this.videoElement.nativeElement);
      this.camera = camera;
      await camera.setDevice(deviceId);
      if (this.camera !== camera) return;

      const device = this.availableCameras().find(d => d.deviceId === deviceId);
      if (device) {
        this.currentDevice.set(device);
        this.currentCameraIndex.set(this.availableCameras().indexOf(device));
      }

      // Initialize QR canvas if not already done
      if (!this.qrCanvas) {
        const canvas = this.canvasElement.nativeElement;
        this.qrCanvas = new QRCanvas({ overlay: canvas });
      }

      // Start scanning
      this.startScanning();
    } catch (error) {
      this.logger.error('Failed to switch to different camera:', error);
      if (error instanceof Error) {
        this.errorMessage.set(`Failed to switch camera: ${error.message}`);
      } else {
        this.errorMessage.set('Failed to switch camera');
      }
    }
  }
}
