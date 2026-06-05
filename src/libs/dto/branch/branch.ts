export class BranchDto {
  id: string;
  name: string;
  location?: string | null;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}
