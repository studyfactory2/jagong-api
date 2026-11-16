export interface MemberMemoResponse {
  userId: string;
  notes: string | null;
  updatedAt: string;
}

export interface UpdateMemberMemoResponse extends MemberMemoResponse {
  // False means the current value already matches, not proof of a past request.
  changed: boolean;
}
