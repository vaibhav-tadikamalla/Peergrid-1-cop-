import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import crypto from 'node:crypto';
import { query } from '../db/pool';
import { authenticate } from '../auth/middleware';
import { permissionService } from '../services/permissionService';
import { generateOTP } from '../auth/otp';

const shareSchema = z.object({
  email: z.string().email().optional(),
  targetEmail: z.string().email().optional(),
  role: z.enum(['editor', 'commenter', 'viewer']).default('editor'),
}).refine((data) => !!(data.email ?? data.targetEmail), {
  message: 'email or targetEmail is required',
});

const updateRoleSchema = z.object({
  role: z.enum(['editor', 'commenter', 'viewer']),
});

export async function registerCollaboratorRoutes(app: FastifyInstance): Promise<void> {
  // GET /api/documents/:id/collaborators
  app.get('/api/documents/:id/collaborators', { preHandler: [authenticate] }, async (request, reply) => {
    const userId = request.user!.sub;
    const { id: documentId } = request.params as { id: string };

    const canRead = await permissionService.canRead(documentId, userId);
    if (!canRead) {
      return reply.code(403).send({ error: 'Forbidden' });
    }

    const collaborators = await permissionService.getCollaborators(documentId);
    return reply.send({ collaborators });
  });

  const generateShareOtpHandler = async (request: any, reply: any) => {
    const userId = request.user!.sub;
    const { id: documentId } = request.params as { id: string };

    const canManage = await permissionService.canManage(documentId, userId);
    if (!canManage) {
      return reply.code(403).send({ error: 'Forbidden', message: 'Only editors/owners can share' });
    }

    const parsed = shareSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Validation Error', details: parsed.error.errors });
    }

    const email = parsed.data.email ?? parsed.data.targetEmail!;
    const { role } = parsed.data;

    // Generate OTP
    const { otp, hash } = generateOTP();
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes

    await query(
      `INSERT INTO share_tokens (document_id, created_by, token_hash, token_type, target_role, target_email, expires_at)
       VALUES ($1, $2, $3, 'otp', $4, $5, $6)`,
      [documentId, userId, hash, role, email, expiresAt],
    );

    // Email integration placeholder — OTP returned in dev response only
    // Production: wire up an email transport (SendGrid, SES, etc.)
    const isDev = process.env.NODE_ENV !== 'production';

    return reply.send({
      success: true,
      message: `OTP generated for ${email}`,
      ...(isDev && { otp }), // Only expose OTP in development
    });
  };

  // POST /api/documents/:id/share — generate OTP or magic link
  app.post('/api/documents/:id/share', { preHandler: [authenticate] }, generateShareOtpHandler);

  // POST /api/documents/:id/share/otp — compatibility endpoint
  app.post('/api/documents/:id/share/otp', { preHandler: [authenticate] }, generateShareOtpHandler);

  // POST /api/documents/:id/verify-otp
  app.post('/api/documents/:id/verify-otp', { preHandler: [authenticate] }, async (request, reply) => {
    const userId = request.user!.sub;
    const { id: documentId } = request.params as { id: string };

    const schema = z.object({ otp: z.string().length(6) });
    const parsed = schema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Validation Error' });
    }

    const { otp } = parsed.data;
    const hash = crypto.createHash('sha256').update(otp).digest('hex');
    const ipAddress = request.ip ?? '0.0.0.0';

    const result = await (await import('../auth/otp')).verifyAndRedeemOTP({
      tokenHash: hash,
      documentId,
      userId,
      ipAddress,
    });

    if (!result.success) {
      return reply.code(400).send({ error: 'Invalid or expired OTP' });
    }

    return reply.send({ success: true, role: result.role });
  });

  // POST /api/documents/:id/share/redeem
  app.post('/api/documents/:id/share/redeem', { preHandler: [authenticate] }, async (request, reply) => {
    const userId = request.user!.sub;
    const { id: documentId } = request.params as { id: string };

    const schema = z.object({ token: z.string().length(6) });
    const parsed = schema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Validation Error' });
    }

    const hash = crypto.createHash('sha256').update(parsed.data.token).digest('hex');
    const ipAddress = request.ip ?? '0.0.0.0';

    const result = await (await import('../auth/otp')).verifyAndRedeemOTP({
      tokenHash: hash,
      documentId,
      userId,
      ipAddress,
    });

    if (!result.success) {
      return reply.code(400).send({ error: 'Invalid or expired token' });
    }

    return reply.send({ success: true, role: result.role });
  });

  // PATCH /api/documents/:id/collaborators/:userId
  app.patch('/api/documents/:id/collaborators/:collaboratorId', { preHandler: [authenticate] }, async (request, reply) => {
    const userId = request.user!.sub;
    const { id: documentId, collaboratorId } = request.params as { id: string; collaboratorId: string };

    const canManage = await permissionService.canManage(documentId, userId);
    if (!canManage) {
      return reply.code(403).send({ error: 'Forbidden' });
    }

    if (collaboratorId === userId) {
      return reply.code(400).send({ error: 'Cannot change own role' });
    }

    const parsed = updateRoleSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Validation Error', details: parsed.error.errors });
    }

    await permissionService.grantPermission(documentId, collaboratorId, parsed.data.role, userId);
    return reply.send({ success: true });
  });

  // DELETE /api/documents/:id/collaborators/:collaboratorId
  app.delete('/api/documents/:id/collaborators/:collaboratorId', { preHandler: [authenticate] }, async (request, reply) => {
    const userId = request.user!.sub;
    const { id: documentId, collaboratorId } = request.params as { id: string; collaboratorId: string };

    const canManage = await permissionService.canManage(documentId, userId);
    if (!canManage) {
      return reply.code(403).send({ error: 'Forbidden' });
    }

    // Can't remove the owner
    const ownerResult = await query(
      `SELECT user_id FROM document_permissions WHERE document_id = $1 AND role = 'owner'`,
      [documentId],
    );
    if (ownerResult.rows.some((r) => r.user_id === collaboratorId)) {
      return reply.code(400).send({ error: 'Cannot remove the document owner' });
    }

    await permissionService.revokePermission(documentId, collaboratorId);
    return reply.send({ success: true });
  });
}
