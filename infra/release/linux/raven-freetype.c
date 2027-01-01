/*
 * Lets the AppImage's WebKitGTK read colour fonts through the system's FreeType.
 *
 * WebKitGTK is compiled against the build image's FreeType 2.11, and FreeType is left to
 * the system. FreeType 2.13 made two structs of its COLRv1 interface larger without a new
 * soname: FT_ColorStop.stop_offset became 16.16, and FT_ColorStopIterator gained
 * read_variable. The same WebKitGTK then reads gradients at the wrong places and aborts on
 * the first emoji it draws from a COLRv1 font (Noto Color Emoji on Fedora, for one).
 *
 * finish-linux-appimage.sh points WebKitGTK's imports of the two functions that fill these
 * structs here. Nothing else in the process, and no program Raven starts, is affected.
 */
#include <stdint.h>
#include <string.h>

#include <ft2build.h>
#include FT_FREETYPE_H
#include FT_COLOR_H

#if FREETYPE_MAJOR > 2 || (FREETYPE_MAJOR == 2 && FREETYPE_MINOR >= 13)
#error "This image's FreeType has the new structs, so WebKitGTK needs no translating: remove raven-freetype.c."
#endif

/* The two structs as FreeType 2.13 and newer lay them out, and what contains them. */
typedef struct {
    FT_Fixed stop_offset;
    FT_ColorIndex color;
} NewColorStop;

typedef struct {
    FT_UInt num_color_stops;
    FT_UInt current_color_stop;
    FT_Byte *p;
    FT_Bool read_variable;
} NewColorStopIterator;

typedef struct {
    FT_PaintExtend extend;
    NewColorStopIterator color_stop_iterator;
} NewColorLine;

typedef struct { NewColorLine colorline; FT_Vector p0, p1, p2; } NewLinearGradient;
typedef struct { NewColorLine colorline; FT_Vector c0; FT_Pos r0; FT_Vector c1; FT_Pos r1; } NewRadialGradient;
typedef struct { NewColorLine colorline; FT_Vector center; FT_Fixed start_angle, end_angle; } NewSweepGradient;

typedef union {
    FT_COLR_Paint old;
    struct {
        FT_PaintFormat format;
        union {
            NewLinearGradient linear;
            NewRadialGradient radial;
            NewSweepGradient sweep;
        } u;
    } wide;
    unsigned char room[sizeof(FT_COLR_Paint) + 64];
} AnyPaint;

/* The old iterator has no field for read_variable, so it travels in the top bit of the
 * table pointer, which no address in a program uses and which only FreeType follows. */
#define VARIABLE ((uintptr_t)1 << 63)

static int has_new_structs(FT_Face face)
{
    FT_Int major = 0, minor = 0, patch = 0;
    FT_Library_Version(face->glyph->library, &major, &minor, &patch);
    return major > 2 || (major == 2 && minor >= 13);
}

static void narrow_iterator(FT_ColorStopIterator *to, const NewColorStopIterator *from)
{
    to->num_color_stops = from->num_color_stops;
    to->current_color_stop = from->current_color_stop;
    to->p = (FT_Byte *)((uintptr_t)from->p | (from->read_variable ? VARIABLE : 0));
}

static void narrow_colorline(FT_ColorLine *to, const NewColorLine *from)
{
    to->extend = from->extend;
    narrow_iterator(&to->color_stop_iterator, &from->color_stop_iterator);
}

FT_Bool RV_Get_Paint(FT_Face face, FT_OpaquePaint opaque_paint, FT_COLR_Paint *paint)
{
    if (!face || !paint || !has_new_structs(face))
        return FT_Get_Paint(face, opaque_paint, paint);

    AnyPaint any;
    memset(&any, 0, sizeof any);
    if (!FT_Get_Paint(face, opaque_paint, &any.old))
        return 0;

    /* Every other kind of paint is laid out as before. */
    *paint = any.old;
    switch (any.old.format) {
    case FT_COLR_PAINTFORMAT_LINEAR_GRADIENT: {
        const NewLinearGradient *from = &any.wide.u.linear;
        narrow_colorline(&paint->u.linear_gradient.colorline, &from->colorline);
        paint->u.linear_gradient.p0 = from->p0;
        paint->u.linear_gradient.p1 = from->p1;
        paint->u.linear_gradient.p2 = from->p2;
        break;
    }
    case FT_COLR_PAINTFORMAT_RADIAL_GRADIENT: {
        const NewRadialGradient *from = &any.wide.u.radial;
        narrow_colorline(&paint->u.radial_gradient.colorline, &from->colorline);
        paint->u.radial_gradient.c0 = from->c0;
        paint->u.radial_gradient.r0 = from->r0;
        paint->u.radial_gradient.c1 = from->c1;
        paint->u.radial_gradient.r1 = from->r1;
        break;
    }
    case FT_COLR_PAINTFORMAT_SWEEP_GRADIENT: {
        const NewSweepGradient *from = &any.wide.u.sweep;
        narrow_colorline(&paint->u.sweep_gradient.colorline, &from->colorline);
        paint->u.sweep_gradient.center = from->center;
        paint->u.sweep_gradient.start_angle = from->start_angle;
        paint->u.sweep_gradient.end_angle = from->end_angle;
        break;
    }
    default:
        break;
    }
    return 1;
}

FT_Bool RV_Get_Colorline_Stops(FT_Face face, FT_ColorStop *color_stop, FT_ColorStopIterator *iterator)
{
    if (!face || !color_stop || !iterator || !has_new_structs(face))
        return FT_Get_Colorline_Stops(face, color_stop, iterator);

    NewColorStopIterator wide = {
        iterator->num_color_stops,
        iterator->current_color_stop,
        (FT_Byte *)((uintptr_t)iterator->p & ~VARIABLE),
        ((uintptr_t)iterator->p & VARIABLE) != 0,
    };
    NewColorStop stop;
    memset(&stop, 0, sizeof stop);
    if (!FT_Get_Colorline_Stops(face, (FT_ColorStop *)&stop, (FT_ColorStopIterator *)&wide))
        return 0;

    color_stop->stop_offset = (FT_F2Dot14)(stop.stop_offset / 4); /* 16.16 to 2.14 */
    color_stop->color = stop.color;
    narrow_iterator(iterator, &wide);
    return 1;
}
