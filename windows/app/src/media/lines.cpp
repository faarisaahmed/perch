// What OpenH264 has no options for: lines.rs does its search along a block's row and column, sharp.rs says how fine each
// picture is, and a big one doesn't hold back those after it. Compiled by build.rs with OpenH264's own headers, as this
// takes its inner structures; what to do with them is all in lines.rs and sharp.rs.
#include <cstdint>
#include <sstream>
#define private public
#include "welsEncoderExt.h"
#undef private
#include "svc_motion_estimate.h"

using namespace WelsEnc;

// As in lines.rs.
struct Block {
  const uint8_t* own; const uint8_t* there; const uint16_t* cost;
  PSampleSadSatdCostFunc sad;
  int32_t own_stride, stride, x, y, size, min, max;
  uint32_t fixed, best;
  int32_t mv;
};
extern "C" bool roost_search_line (const void* funcs, Block* block, bool vertical);

static PLineFullSearchFunc down, across;

static void search (SWelsFuncPtrList* funcs, SWelsME* me, uint16_t* mvd, const int32_t enc_stride, const int32_t ref_stride,
                    const int16_t min_mv, const int16_t max_mv, const bool vertical) {
  const int32_t size = me->uiBlockSize == BLOCK_16x16 ? 16 : me->uiBlockSize == BLOCK_8x8 ? 8 : 0;
  Block b = { me->pEncMb, me->pColoRefMb, mvd - (vertical ? me->sMvp.iMvY : me->sMvp.iMvX), funcs->sSampleDealingFuncs.pfSampleSad[me->uiBlockSize],
              enc_stride, ref_stride, me->iCurMeBlockPixX, me->iCurMeBlockPixY, size, min_mv, max_mv,
              * (mvd - (vertical ? me->sMvp.iMvX : me->sMvp.iMvY)), me->uiSadCost, 0 };
  if (!size || !roost_search_line (funcs, &b, vertical)) {
    (vertical ? down : across) (funcs, me, mvd, enc_stride, ref_stride, min_mv, max_mv, vertical);
    return;
  }
  if (b.best < me->uiSadCost) {
    me->sMv.iMvX = vertical ? 0 : b.mv;
    me->sMv.iMvY = vertical ? b.mv : 0;
    me->uiSadCost = b.best;
    me->pRefMb = me->pColoRefMb + (intptr_t) b.mv * (vertical ? ref_stride : 1);
  }
}

// As in sharp.rs, which says how fine a picture may be, just before OpenH264 chooses.
struct Picture {
  int64_t at, rate, last_bits;
  uint32_t moved, blocks;
  int32_t least, most;
  bool part, screen, scrolled;
};
extern "C" void roost_limits (const void* encoder, Picture* picture);
extern "C" void roost_chosen (const void* encoder, const Picture* picture, int32_t q);

static PWelsRCPictureInitFunc choose;

static void limited (sWelsEncCtx* ctx, long long at) {
  SWelsSvcRc* rc = &ctx->pWelsSvcRc[ctx->uiDependencyId];
  SRCTemporal* t = &rc->pTemporalOverRc[ctx->uiTemporalId];
  const int32_t least = t->iMinQp, most = t->iMaxQp;
  const bool part = ctx->eSliceType == P_SLICE, screen = ctx->pSvcParam->iUsageType == SCREEN_CONTENT_REAL_TIME;
  Picture p = { at, rc->iBitRate, rc->iFrameDqBits, 0, 0, least, most, part, screen, false };
  if (part && screen) {
    const SScrollDetectionParam& s = static_cast<SVAAFrameInfoExt*> (ctx->pVaa)->sScrollDetectInfo;
    p.scrolled = s.bScrollDetectFlag && (s.iScrollMvX | s.iScrollMvY);
    const uint8_t* still = static_cast<SVAAFrameInfoExt*> (ctx->pVaa)->pVaaBestBlockStaticIdc;
    p.blocks = ctx->pCurDqLayer->iMbWidth * ctx->pCurDqLayer->iMbHeight * 4;
    for (uint32_t i = 0; still && i < p.blocks; i++) p.moved += still[i] == NO_STATIC;
  }
  roost_limits (ctx, &p);
  // (Only then: before an encoder's first picture they aren't set yet.)
  const bool set = p.least != least || p.most != most;
  if (set) { t->iMinQp = p.least; t->iMaxQp = p.most; }
  choose (ctx, at);
  if (set) { t->iMinQp = least; t->iMaxQp = most; }
  roost_chosen (ctx, &p, ctx->iGlobalQp);
}

// Gives an encoder that has its parameters that search: what lines.rs will know it by, or null if it keeps its own.
extern "C" const void* roost_quicken (ISVCEncoder* encoder) {
  sWelsEncCtx* ctx = static_cast<CWelsH264SVCEncoder*> (encoder)->m_pEncContext;
  SWelsFuncPtrList* f = ctx ? ctx->pFuncList : nullptr;
  if (!f || !f->pfVerticalFullSearch || !f->pfHorizontalFullSearch) return nullptr;
  // (The same for every encoder: OpenH264 picks them by processor.)
  static const bool known = (down = f->pfVerticalFullSearch, across = f->pfHorizontalFullSearch, true);
  if (!known || f->pfVerticalFullSearch != down || f->pfHorizontalFullSearch != across) return nullptr;
  f->pfVerticalFullSearch = f->pfHorizontalFullSearch = search;
  return f;
}

// Eight pictures share a budget, and once one took a tenth more than that, every other picture was held back until it was
// made good: 0.2 s after each new page, and often while one scrolled. Three times the budget now; what bounds it is the half
// second's worth that may go out ahead of the bitrate, as before. (The option for it is read only before there is an encoder.)
extern "C" void roost_go_on (ISVCEncoder* encoder) {
  sWelsEncCtx* ctx = static_cast<CWelsH264SVCEncoder*> (encoder)->m_pEncContext;
  if (ctx && ctx->pWelsSvcRc) ctx->pWelsSvcRc[0].iRcVaryPercentage = 200;
}

// Lets sharp.rs say how fine its pictures may be. (OpenH264 has one such function for the way Roost sets its bitrate.)
extern "C" void roost_sharpen (ISVCEncoder* encoder) {
  sWelsEncCtx* ctx = static_cast<CWelsH264SVCEncoder*> (encoder)->m_pEncContext;
  if (!ctx || !ctx->pFuncList || !ctx->pWelsSvcRc) return;
  PWelsRCPictureInitFunc& f = ctx->pFuncList->pfRc.pfWelsRcPictureInit;
  static const PWelsRCPictureInitFunc first = choose = f;
  if (f && f == first) f = limited;
}

// If the picture being encoded, by one set for a screen, is the last one scrolled: how many of its blocks changed, in
// hundredths. 0 if not: OpenH264's own flag also says so of one that stood still, "scrolled, by nothing".
extern "C" uint32_t roost_scrolled (ISVCEncoder* encoder) {
  sWelsEncCtx* ctx = static_cast<CWelsH264SVCEncoder*> (encoder)->m_pEncContext;
  if (!ctx || !ctx->pVaa || !ctx->pCurDqLayer || ctx->pSvcParam->iUsageType != SCREEN_CONTENT_REAL_TIME) return 100;
  const SScrollDetectionParam& s = static_cast<SVAAFrameInfoExt*> (ctx->pVaa)->sScrollDetectInfo;
  if (!s.bScrollDetectFlag || ! (s.iScrollMvX | s.iScrollMvY)) return 0;
  const int32_t (*sad)[4] = ctx->pVaa->sVaaCalcInfo.pSad8x8;
  if (!sad) return 100;
  const uint32_t blocks = ctx->pCurDqLayer->iMbWidth * ctx->pCurDqLayer->iMbHeight;
  uint32_t changed = 0;
  for (uint32_t i = 0; i < blocks; i++) changed += (sad[i][0] | sad[i][1] | sad[i][2] | sad[i][3]) != 0;
  // The lists are for what comes into view. With less than a fortieth of the picture new, they cost a tenth of all the encoding,
  // for 0.1 dB of real text.
  const uint8_t* still = static_cast<SVAAFrameInfoExt*> (ctx->pVaa)->pVaaBestBlockStaticIdc;
  uint32_t fresh = 0;
  for (uint32_t i = 0; still && i < blocks * 4; i++) fresh += still[i] == NO_STATIC;
  if (still && fresh * 10 < blocks) return 0;
  return changed * 100 / blocks;
}
