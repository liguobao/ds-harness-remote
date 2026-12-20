import { z } from 'zod';
import { deviceNameSchema, devicePlatformSchema, deviceTokenPairSchema } from '@ds-harness-remote/protocol';
export const pairingDeviceSchema = z.object({
    deviceId: z.string().min(1).max(128), name: deviceNameSchema, role: z.enum(['host', 'client']),
    platform: devicePlatformSchema, identityKey: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    clientVersion: z.string().nullable().optional(), harnessVersion: z.string().nullable().optional(),
}).strict();
export const pairingCreatedSchema = z.object({ v: z.literal(1), sessionId: z.string().uuid(), expiresAt: z.number().int().positive(),
    serverPublicKey: z.string().regex(/^[A-Za-z0-9_-]{43}$/), scanSecret: z.string().regex(/^[A-Za-z0-9_-]{43}$/), host: pairingDeviceSchema }).strict();
export const pairingCredentialsSchema = z.object({ account: z.string().min(1).max(254), accountKind: z.enum(['standard', 'device_only']),
    device: pairingDeviceSchema, inboundOnly: z.boolean(), pairingRestricted: z.boolean(), tokens: deviceTokenPairSchema }).strict();
export const pairingStatusSchema = z.object({ v: z.literal(1), sessionId: z.string().uuid(),
    state: z.enum(['created', 'claimed', 'approved', 'completed', 'failed', 'cancelled', 'expired']),
    expiresAt: z.number().int().positive(), recoverUntil: z.number().int().positive(), failureReason: z.string().nullable(),
    attemptConsumed: z.boolean(), submissionId: z.string().nullable(), host: pairingDeviceSchema,
    mobile: pairingDeviceSchema.nullable(), credentials: pairingCredentialsSchema.nullable() }).strict();
export type PairingCredentials = z.infer<typeof pairingCredentialsSchema>;
/** Snapshot captured before the paired Host submission or status request. */
export interface PairingAuthorization {
    generation: string | undefined;
    sessionId: string;
}
export interface HostPairingView {
    sessionId: string;
    state: z.infer<typeof pairingStatusSchema>['state'];
    expiresAt: number;
    serverUrl: string;
    hostFingerprint: string;
    qrPayload?: string;
    mobile?: {
        deviceId: string;
        name: string;
        fingerprint: string;
    };
    failureReason?: string;
    canRetry: boolean;
    localSaved: boolean;
}
export const savedPairingSchema = z.object({ serverUrl: z.string().url(), deviceId: z.string(), session: pairingCreatedSchema, qrFormat: z.literal('fragment-ticket-v1').optional(),
    state: pairingStatusSchema.shape.state, mobile: pairingDeviceSchema.optional(), submission: z.string().optional(), localSaved: z.boolean() }).strict();
