import { NextRequest, NextResponse } from 'next/server';
import { getAuthContext } from '@/lib/authz';
import { toAuthErrorResponse } from '@/lib/authz/route-error';
import {
  executeAccountDeletion,
  getRequiredServiceClientOrThrow,
} from '@/lib/lifecycle/deletion';

export async function DELETE(req: NextRequest) {
  try {
    const authContext = await getAuthContext(req);
    const body = await req.json().catch(() => ({}));

    const confirmed =
      body?.confirm === 'DELETE_ACCOUNT' || body?.confirmUserId === authContext.userId;

    if (!confirmed) {
      return NextResponse.json(
        {
          success: false,
          code: 'CONFIRMATION_REQUIRED',
          error:
            'Explicit confirmation required: supply confirm: "DELETE_ACCOUNT" or confirmUserId.',
        },
        { status: 400 }
      );
    }

    const service = getRequiredServiceClientOrThrow();
    const result = await executeAccountDeletion({
      service,
      userId: authContext.userId,
    });

    return NextResponse.json({
      success: true,
      ...result,
    });
  } catch (err) {
    return toAuthErrorResponse(err, 'Failed deleting user account.', 'API Account DELETE Error');
  }
}
