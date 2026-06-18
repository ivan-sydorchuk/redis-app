import { Injectable, NotFoundException } from '@nestjs/common';
import { v4 as uuidv4 } from 'uuid';
import { CacheService } from '../cache/cache.service';
import { CreateCourseDto } from './dto/create-course.dto';
import { UpdateCourseDto } from './dto/update-course.dto';

export interface Course {
  id: string;
  title: string;
}

@Injectable()
export class CoursesService {
  constructor(private readonly cache: CacheService) {}

  private key(id: string): string {
    return `course:${id}`;
  }

  async create(dto: CreateCourseDto): Promise<Course> {
    const id = uuidv4();
    const course: Course = { id, title: dto.title };
    const key = this.key(id);
    const val = JSON.stringify(course);

    // Write order matters: L2 must be authoritative before we broadcast.
    // If we published first, other instances would evict L1 and re-read stale L2.
    await this.cache.l2Set(key, val); // 1. source of truth
    this.cache.l1Set(key, val);       // 2. warm own L1
    await this.cache.publish(key);    // 3. invalidate all L1s (including own)

    console.log(`[CoursesService] created key=${key} pid=${process.pid}`);
    return course;
  }

  async update(id: string, dto: UpdateCourseDto): Promise<Course> {
    const key = this.key(id);

    // Read from L2 to verify existence — don't trust L1 which may be stale.
    const existing = await this.cache.l2Get(key);
    if (!existing) throw new NotFoundException(`Course ${id} not found`);

    const course: Course = { ...JSON.parse(existing), ...dto };
    const val = JSON.stringify(course);

    await this.cache.l2Set(key, val);
    this.cache.l1Set(key, val);
    await this.cache.publish(key);

    console.log(`[CoursesService] updated key=${key} pid=${process.pid}`);
    return course;
  }

  async findOne(id: string): Promise<Course> {
    const key = this.key(id);

    // L1 first — nanosecond-fast, no network
    const l1 = this.cache.l1Get(key);
    if (l1) {
      console.log(`[CoursesService] L1 hit key=${key} pid=${process.pid}`);
      return JSON.parse(l1);
    }

    // L1 miss → L2 (shared Redis)
    const l2 = await this.cache.l2Get(key);
    if (l2) {
      console.log(`[CoursesService] L2 hit key=${key} pid=${process.pid}`);
      this.cache.l1Set(key, l2); // lazy-populate L1 for next read
      return JSON.parse(l2);
    }

    throw new NotFoundException(`Course ${id} not found`);
  }
}
