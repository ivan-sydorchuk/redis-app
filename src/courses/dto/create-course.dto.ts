import { ApiProperty } from '@nestjs/swagger';

export class CreateCourseDto {
  @ApiProperty({ example: 'Redis Caching', description: 'Course title' })
  title: string;
}
