import { ApiPropertyOptional } from '@nestjs/swagger';

export class UpdateCourseDto {
  @ApiPropertyOptional({ example: 'Redis Caching v2', description: 'New course title' })
  title?: string;
}
